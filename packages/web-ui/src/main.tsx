import React from 'react';
import { createRoot } from 'react-dom/client';
import '@/styles/app.css';
import { installAutoHideScrollbars } from '@/lib/auto-hide-scrollbars';
import { App } from './App';

installAutoHideScrollbars();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
