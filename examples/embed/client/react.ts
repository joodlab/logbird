import { LogbirdHistory } from '@logbird/embed/react';
import { createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { container, options } from './options';

createRoot(container).render(createElement(StrictMode, null, createElement(LogbirdHistory, options)));
