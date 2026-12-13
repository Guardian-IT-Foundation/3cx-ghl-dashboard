// In-process event bus that feeds the dashboard's live stream (Server-Sent Events).
import { EventEmitter } from 'node:events';
export const bus = new EventEmitter();
bus.setMaxListeners(500);
