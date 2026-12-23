import { defineHistoryElement } from './dom';

// For a page without a bundler: loading this file registers <logbird-history>.
defineHistoryElement();

export * from './dom';
export * from './index';
