import { createApp } from "./app.ts";
import { scheduled } from "./scheduled.ts";

/** HTTP は Hono アプリの `fetch`、Cron Trigger は `scheduled` が受ける。 */
export default Object.assign(createApp(), { scheduled });

export { SheetWriter } from "./do/index.ts";
