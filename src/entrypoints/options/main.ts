import { mount } from 'svelte';
import { z } from 'zod';
import App from './App.svelte';
import '@/ui/theme.css';

// Extension pages forbid eval; tell zod not to try it.
z.config({ jitless: true });

const target = document.getElementById('app');
if (!target) throw new Error('Missing #app element');

mount(App, { target });
