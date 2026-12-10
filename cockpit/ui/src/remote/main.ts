import { mount } from 'svelte';
import './remote.css';
import RemoteApp from './RemoteApp.svelte';

mount(RemoteApp, { target: document.getElementById('app')! });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
}
