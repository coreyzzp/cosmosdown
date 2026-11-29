import React from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Route, Routes } from 'react-router-dom';
import { AppShell } from '@/pages/AppShell';
import '@/styles/app.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root mount element');
}

createRoot(container).render(
  <React.StrictMode>
    <HashRouter>
      <Routes>
        <Route path="*" element={<AppShell />} />
      </Routes>
    </HashRouter>
  </React.StrictMode>
);
