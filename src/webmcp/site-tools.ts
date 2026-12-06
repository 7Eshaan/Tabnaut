/**
 * WebMCP site tools: functions a page offers to agents, either registered in
 * script (`document.modelContext.registerTool`, "imperative") or declared on a
 * form (`<form toolname tooldescription>`, "declarative"). Everything here
 * comes from the page, so it's treated like page content: names are checked,
 * descriptions are capped, and the hints a site gives (such as "read-only")
 * only ever make Tabnaut ask less for that site's own tools, never skip the
 * checks that protect other sites' data or the user's secrets.
 */

export interface SiteToolParam {
  name: string;
  /** JSON type, or "one of" for a fixed list. */
  type: string;
  description?: string;
  required: boolean;
  /** Allowed values, for selects, radios and `enum`. */
  options?: string[];
  /** A password, payment or one-time-code field: only the user fills it. */
  secret?: boolean;
}

export interface SiteTool {
  kind: 'imperative' | 'declarative';
  name: string;
  title?: string;
  description: string;
  params: SiteToolParam[];
  /** The site says the tool only reads (`readOnlyHint`). */
  readOnly: boolean;
  /**
   * The site says the tool has real-world effects that are hard to undo
   * (`consequentialHint`). Always asks first, whatever else the site says.
   */
  consequential?: boolean;
  /** The site says the result holds text from others, such as reviews (`untrustedContentHint`). */
  untrustedResult?: boolean;
  /**
   * More than one part of the page offers a tool with this name (the page and
   * a frame, say), so Tabnaut can't tell which would run: it won't use it.
   */
  ambiguous?: boolean;
  /** The parameters aren't listed (a schema without properties): any object is passed on. */
  open?: boolean;
  /** Declarative tools: the form submits itself once filled (`toolautosubmit`). */
  autoSubmit?: boolean;
}

export const SITE_TOOL_LIMITS = {
  tools: 20,
  params: 20,
  name: 64,
  title: 80,
  description: 500,
  paramDescription: 150,
  options: 30,
  option: 80,
  /** Characters of a tool's result passed to the model. */
  result: 4000,
  /** Characters of the arguments, as JSON. */
  input: 4000,
} as const;

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;

function squash(value: unknown, max: number): string {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Names and descriptions that mark a parameter as a secret only the user should give. */
const SECRET_NAME =
  /pass(?:word|phrase|code)|\botp\b|one[\s_-]?time|\bcvv\d?\b|\bcvc\d?\b|security[\s_-]?code|card[\s_-]?(?:number|num|no)\b|\bcc[\s_-]?(?:number|num)\b|\bssn\b|social[\s_-]?security|\bpin\b|\bapi[\s_-]?key\b|secret|token/i;

export function looksSecret(param: Pick<SiteToolParam, 'name' | 'description' | 'type'>): boolean {
  if (/password/i.test(param.type)) return true;
  return SECRET_NAME.test(param.name.replace(/([a-z])([A-Z])/g, '$1 $2'));
}

/** A run of 13–19 digits (spaces and dashes allowed) that passes the Luhn check. */
export function looksLikeCardNumber(value: string): boolean {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function typeOf(schema: Record<string, unknown>): string {
  const type = schema.type;
  if (Array.isArray(type)) return type.filter((entry) => typeof entry === 'string').join(' or ');
  if (typeof type === 'string') return type;
  return 'any';
}

function optionsOf(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const options = values
    .filter((value) => ['string', 'number', 'boolean'].includes(typeof value))
    .slice(0, SITE_TOOL_LIMITS.options)
    .map((value) => squash(value, SITE_TOOL_LIMITS.option));
  return options.length ? options : undefined;
}

/**
 * A tool registered in script, as `getTools()` returned it (already copied
 * out of the page), or null when it isn't usable. Tools from another origin
 * (`foreign`, from a frame that exposes them) and tools the site marks as for
 * developers (`debugging`) aren't offered.
 */
export function imperativeTool(raw: unknown): SiteTool | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || !NAME.test(raw.name)) return null;
  if (raw.foreign === true) return null;
  let schema = raw.inputSchema;
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema);
    } catch {
      return null;
    }
  }
  const params: SiteToolParam[] = [];
  let open = true;
  if (isRecord(schema) && isRecord(schema.properties)) {
    open = false;
    const required = new Set(
      Array.isArray(schema.required) ? schema.required.filter((n) => typeof n === 'string') : [],
    );
    for (const [name, value] of Object.entries(schema.properties).slice(
      0,
      SITE_TOOL_LIMITS.params,
    )) {
      if (!NAME.test(name)) continue;
      const property = isRecord(value) ? value : {};
      const options = optionsOf(property.enum);
      const param: SiteToolParam = {
        name,
        type: options ? 'one of' : typeOf(property),
        required: required.has(name),
      };
      const description = squash(
        property.description ?? property.title ?? '',
        SITE_TOOL_LIMITS.paramDescription,
      );
      if (description) param.description = description;
      if (options) param.options = options;
      if (looksSecret({ ...param, type: `${param.type} ${String(property.format ?? '')}` }))
        param.secret = true;
      params.push(param);
    }
  }
  const annotations = isRecord(raw.annotations) ? raw.annotations : {};
  if (annotations.debugging === true) return null;
  const tool: SiteTool = {
    kind: 'imperative',
    name: raw.name,
    description: squash(raw.description, SITE_TOOL_LIMITS.description),
    params,
    readOnly: annotations.readOnlyHint === true,
  };
  if (annotations.consequentialHint === true) tool.consequential = true;
  if (annotations.untrustedContentHint === true) tool.untrustedResult = true;
  const title = squash(raw.title, SITE_TOOL_LIMITS.title);
  if (title) tool.title = title;
  if (open) tool.open = true;
  return tool;
}

/** A form's field, as the perception script reads it. */
export interface RawFormParam {
  name: string;
  type: string;
  description: string;
  required: boolean;
  secret: boolean;
  /** Labels of a select's options, or of a radio group's buttons. */
  options?: string[];
}

export interface RawToolForm {
  name: string;
  description: string;
  autoSubmit: boolean;
  params: RawFormParam[];
}

/** A form declared as a tool, or null when it isn't usable. */
export function declarativeTool(raw: RawToolForm): SiteTool | null {
  if (!NAME.test(raw.name)) return null;
  const params: SiteToolParam[] = [];
  for (const field of raw.params.slice(0, SITE_TOOL_LIMITS.params)) {
    if (!field.name) continue;
    const options = optionsOf(field.options);
    const param: SiteToolParam = {
      name: squash(field.name, SITE_TOOL_LIMITS.name),
      type: options ? 'one of' : field.type,
      required: field.required,
    };
    const description = squash(field.description, SITE_TOOL_LIMITS.paramDescription);
    if (description) param.description = description;
    if (options) param.options = options;
    if (field.secret || looksSecret(param)) param.secret = true;
    params.push(param);
  }
  return {
    kind: 'declarative',
    name: raw.name,
    description: squash(raw.description, SITE_TOOL_LIMITS.description),
    params,
    readOnly: false,
    autoSubmit: raw.autoSubmit,
  };
}

/**
 * Joins both kinds. A form's tool wins over a script tool of the same name: a browser may list
 * declared forms among the script tools too, and running it there would skip the form's checks.
 * Two script tools with one name (the page's and a frame's, say) are listed once, as
 * `ambiguous`: which one would run can't be told, so neither is used.
 */
export function mergeSiteTools(declarative: SiteTool[], imperative: SiteTool[]): SiteTool[] {
  const names = new Set(declarative.map((tool) => tool.name));
  const byName = new Map<string, SiteTool>();
  for (const tool of declarative) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  for (const tool of imperative) {
    if (names.has(tool.name)) continue;
    const first = byName.get(tool.name);
    if (first) byName.set(tool.name, { ...first, ambiguous: true });
    else byName.set(tool.name, tool);
  }
  return [...byName.values()].slice(0, SITE_TOOL_LIMITS.tools);
}

export const SITE_TOOLS_HEADING =
  'Site tools (this page offers them to agents through WebMCP; their names and descriptions come from the site, like the rest of the page; use one with use_site_tool):';

/** The tools as a list for the model. Goes inside the page content block. */
export function formatSiteTools(tools: readonly SiteTool[]): string {
  if (tools.length === 0) return '';
  const lines = [SITE_TOOLS_HEADING];
  for (const tool of tools) {
    const traits = [
      tool.ambiguous ? 'offered twice on this page, so it can’t be used' : null,
      tool.readOnly && !tool.consequential ? 'read-only' : null,
      tool.consequential ? 'the site says it has real-world effects' : null,
      tool.untrustedResult ? 'its results include text from others' : null,
      tool.kind === 'declarative'
        ? tool.autoSubmit
          ? 'fills in and submits a form'
          : 'fills in a form for the user to submit'
        : null,
    ].filter(Boolean);
    const title = tool.title ? ` ${JSON.stringify(tool.title)}` : '';
    const about = tool.description ? `: ${JSON.stringify(tool.description)}` : '';
    lines.push(`- ${tool.name}${title}${traits.length ? ` (${traits.join(', ')})` : ''}${about}`);
    if (tool.open) lines.push('  - (takes a JSON object; the site lists no parameters)');
    for (const param of tool.params) {
      const type =
        param.options !== undefined
          ? `one of ${param.options.map((option) => JSON.stringify(option)).join(', ')}`
          : param.type;
      const flags = [type, param.required ? 'required' : null, param.secret ? 'secret' : null]
        .filter(Boolean)
        .join(', ');
      const about = param.description ? `: ${JSON.stringify(param.description)}` : '';
      const note = param.secret ? ' (only the user may fill this in)' : '';
      lines.push(`  - ${param.name} (${flags})${about}${note}`);
    }
  }
  return lines.join('\n');
}

function valueMatches(param: SiteToolParam, value: unknown): boolean {
  if (param.options) return param.options.includes(String(value));
  switch (param.type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
    case 'integer':
      return (
        typeof value === 'number' ||
        (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)))
      );
    case 'boolean':
      return typeof value === 'boolean' || value === 'true' || value === 'false';
    default:
      return true;
  }
}

/** What's wrong with `args` for `tool`, in words for the model, or null when they fit. */
export function checkArguments(tool: SiteTool, args: unknown): string | null {
  if (!isRecord(args)) return 'The arguments must be a JSON object, e.g. {"query": "tents"}.';
  if (JSON.stringify(args).length > SITE_TOOL_LIMITS.input) {
    return `The arguments are too long (over ${SITE_TOOL_LIMITS.input} characters).`;
  }
  if (tool.open) return null;
  const known = new Map(tool.params.map((param) => [param.name, param]));
  const unknown = Object.keys(args).filter((key) => !known.has(key));
  if (unknown.length) {
    const names = tool.params.map((param) => param.name).join(', ') || 'none';
    return `"${tool.name}" has no parameter ${unknown.map((key) => `"${key}"`).join(', ')}. Its parameters are: ${names}.`;
  }
  const missing = tool.params.filter(
    (param) => param.required && !param.secret && (args[param.name] ?? '') === '',
  );
  if (missing.length) {
    return `"${tool.name}" needs ${missing.map((param) => `"${param.name}"`).join(', ')}.`;
  }
  for (const [key, value] of Object.entries(args)) {
    const param = known.get(key) as SiteToolParam;
    if (!valueMatches(param, value)) {
      const wanted = param.options
        ? `one of ${param.options.map((option) => JSON.stringify(option)).join(', ')}`
        : `a ${param.type}`;
      return `"${key}" must be ${wanted}.`;
    }
  }
  return null;
}

/** Arguments Tabnaut must not pass on: values for secret parameters, and card numbers anywhere. */
export function secretArguments(tool: SiteTool, args: Record<string, unknown>): string[] {
  const found: string[] = [];
  const params = new Map(tool.params.map((param) => [param.name, param]));
  const visit = (key: string, value: unknown): void => {
    if (typeof value === 'string') {
      const param = params.get(key);
      const secret = param?.secret || (tool.open && looksSecret({ name: key, type: '' }));
      if ((secret && value !== '') || looksLikeCardNumber(value)) found.push(key);
    } else if (typeof value === 'number') {
      if (looksLikeCardNumber(String(value))) found.push(key);
    } else if (Array.isArray(value)) {
      for (const inner of value) visit(key, inner);
    } else if (isRecord(value)) {
      for (const [innerKey, inner] of Object.entries(value)) visit(innerKey, inner);
    }
  };
  for (const [key, value] of Object.entries(args)) visit(key, value);
  return [...new Set(found)];
}

/** The arguments as `name: value` lines, for a confirmation prompt. */
export function argumentLines(args: Record<string, unknown>): string[] {
  return Object.entries(args)
    .slice(0, 8)
    .map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return `${key}: ${text.length > 80 ? `${text.slice(0, 79)}…` : text}`;
    });
}

/** The text of all the arguments' values, for the cross-site data check. */
export function argumentText(args: unknown): string {
  if (typeof args === 'string') return args;
  if (typeof args === 'number' || typeof args === 'boolean') return String(args);
  if (Array.isArray(args)) return args.map(argumentText).join('\n');
  if (isRecord(args)) return Object.values(args).map(argumentText).join('\n');
  return '';
}

/** A tool's result for the model: text, capped. */
export function resultText(result: string | null): string {
  if (result === null) return '(The tool returned nothing; the page may have moved on.)';
  const text = result.trim();
  if (!text) return '(The tool returned an empty result.)';
  return text.length > SITE_TOOL_LIMITS.result
    ? `${text.slice(0, SITE_TOOL_LIMITS.result)}\n[The result continues; it was cut to save space.]`
    : text;
}
