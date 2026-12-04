import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';

const COUNTRIES = [
  'India',
  'United States',
  'Germany',
  'Japan',
  'Brazil',
  'Kenya',
  'Canada',
  'France',
  'Australia',
  'Mexico',
  'Spain',
  'Norway',
];

/** A typical controlled-input React form. */
function SignUp() {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [country, setCountry] = useState('India');
  const [newsletter, setNewsletter] = useState(false);
  const [plan, setPlan] = useState('free');
  const [tips, setTips] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  const submit = (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (!email) {
      setError('Please enter your email address.');
      return;
    }
    setError('');
    setDone(true);
  };

  if (done) {
    return h(
      'main',
      null,
      h('h1', null, `Welcome, ${name}!`),
      h(
        'p',
        { role: 'status' },
        `Email: ${email} · Country: ${country} · Plan: ${plan} · Newsletter: ${newsletter ? 'yes' : 'no'}`,
      ),
    );
  }

  return h(
    'main',
    null,
    h('h1', null, 'Create your account'),
    h(
      'form',
      { 'aria-label': 'Sign up', onSubmit: submit, noValidate: true },
      h('label', { htmlFor: 'name' }, 'Full name'),
      h('input', {
        id: 'name',
        value: name,
        onChange: (e: { target: HTMLInputElement }) => setName(e.target.value),
      }),
      h('label', { htmlFor: 'email' }, 'Email'),
      h('input', {
        id: 'email',
        type: 'email',
        required: true,
        'aria-invalid': error ? true : undefined,
        value: email,
        onChange: (e: { target: HTMLInputElement }) => setEmail(e.target.value),
      }),
      h('label', { htmlFor: 'password' }, 'Password'),
      h('input', {
        id: 'password',
        type: 'password',
        value: password,
        onChange: (e: { target: HTMLInputElement }) => setPassword(e.target.value),
      }),
      h(
        'div',
        {
          role: 'button',
          tabIndex: 0,
          'aria-expanded': tips,
          onClick: () => setTips(!tips),
        },
        'Password tips',
      ),
      tips ? h('p', null, 'Use at least 12 characters.') : null,
      h('label', { htmlFor: 'country' }, 'Country'),
      h(
        'select',
        {
          id: 'country',
          value: country,
          onChange: (e: { target: HTMLSelectElement }) => setCountry(e.target.value),
        },
        COUNTRIES.map((c) => h('option', { key: c, value: c }, c)),
      ),
      h(
        'fieldset',
        null,
        h('legend', null, 'Plan'),
        ['free', 'pro'].map((value) =>
          h(
            'label',
            { key: value },
            h('input', {
              type: 'radio',
              name: 'plan',
              value,
              checked: plan === value,
              onChange: () => setPlan(value),
            }),
            value === 'free' ? 'Free' : 'Pro',
          ),
        ),
      ),
      h(
        'label',
        null,
        h('input', {
          type: 'checkbox',
          checked: newsletter,
          onChange: (e: { target: HTMLInputElement }) => setNewsletter(e.target.checked),
        }),
        'Subscribe to the newsletter',
      ),
      error ? h('p', { role: 'alert' }, error) : null,
      h('button', { type: 'submit' }, 'Create account'),
      h(
        'div',
        { className: 'help', style: { cursor: 'pointer' }, onClick: () => {} },
        'Need help?',
      ),
    ),
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(h(SignUp));
