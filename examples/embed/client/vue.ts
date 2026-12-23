import { LogbirdHistory } from '@logbird/embed/vue';
import { createApp } from 'vue';
import { container, options } from './options';

createApp(LogbirdHistory, { options }).mount(container);
