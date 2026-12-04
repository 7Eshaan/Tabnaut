import { installPerceptionApi } from '@/perception/page-api';

/**
 * Injected on demand with `scripting.executeScript` (never declared in the
 * manifest), so Tabnaut only runs on a page when the user asks it to.
 */
export default defineUnlistedScript(() => {
  installPerceptionApi();
});
