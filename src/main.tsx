import { createRoot } from 'react-dom/client';
import React from 'react';
import App from './App';
import './styles.css';

async function start() {
  if (__STATIC_API__) {
    const { initStaticApi } = await import('./static/static-api');
    await initStaticApi();
  }
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

start();
