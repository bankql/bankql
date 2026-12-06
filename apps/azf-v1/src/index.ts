// Must stay first: registers the OpenTelemetry tracer provider before any
// module grabs a tracer.
import "./instrumentation.js";
import { app } from "@azure/functions";

app.setup({ enableHttpStream: true });

import "./functions/hello.js";
import "./functions/chat.js";
