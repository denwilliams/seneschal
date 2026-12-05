import { fixture, gate, until } from "./coordinator.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

const [root] = process.argv.slice(2);
if (!root) throw new Error("root required");
const f = await fixture({ after() {} }, false, root), entered = gate(), finish = gate();
f.faux.setResponses([async () => {
  entered.resolve(); await finish.promise; return fauxAssistantMessage("Unreachable source answer");
}]);
void f.emit("150.1", "<@UBOT> Busy source prompt"); await entered.promise;
const stream = f.harness.routingStreams.get("C1:coordinator").stream;
stream.appendText("Source preview"); await stream.flush();
const answerTs = f.messages[0]!.ts;
void f.emit("150.2", "Durable waiting reply", answerTs, "U2");
await until(async () => (await (await f.store()).pendingReplyInputs()).length === 1);
process.send?.({ answerTs, messages: f.messages });
setInterval(() => {}, 1000);
