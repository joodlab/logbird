import { defineHistoryElement } from '@logbird/embed/dom';
import { container, options } from './options';

defineHistoryElement();
const element = document.createElement('logbird-history');
Object.assign(element, { options });
container.append(element);
