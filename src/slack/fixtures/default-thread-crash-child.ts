import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { fixture, gate } from "./coordinator.ts";

const [root] = process.argv.slice(2);
if (!root) throw new Error("root required");
const f = await fixture({ after() {} }, false, root, false), entered = gate(), finish = gate();
f.faux.setResponses([async () => { entered.resolve(); await finish.promise; return fauxAssistantMessage("Unreachable answer"); }]);
void f.emit("90.1", "<@UBOT> Interrupted source question"); await entered.promise;
const stream = f.harness.routingStreams.get("C1:90.1").stream;
stream.appendText("Interrupted preview"); await stream.flush();
process.send?.({ messages: f.messages });
setInterval(() => {}, 1000);
