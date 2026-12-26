import { loadMioConfig } from '../../shared-protocol/src/index.ts';
import { MioKernel } from './kernel.ts';

const config = loadMioConfig();
const kernel = new MioKernel({ config });
const { host, port } = await kernel.listen();
console.log(
  `[MioAgent v4] profile=${config.profile} listening on http://${host}:${port} ` +
  `(storage=${kernel.storage.driverName}, bus=${kernel.eventBus.driverName}, sandbox=${kernel.sandboxProvider.mode}:${kernel.sandboxProvider.driverType})`
);