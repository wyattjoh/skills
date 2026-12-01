import { Effect } from "effect";
import { collectRemoteSweep, type RemoteSweepRequest } from "./remote-sweep.ts";
import { Proc } from "./proc.ts";

// Bun.build embeds the coordinator's typed request in stdin, avoiding shell argv size limits.
declare const REMOTE_SWEEP_REQUESTS: string;
const requests = JSON.parse(REMOTE_SWEEP_REQUESTS) as RemoteSweepRequest[];
const result = await Effect.runPromise(
  collectRemoteSweep(requests).pipe(Effect.provide(Proc.layer)),
);
console.log(JSON.stringify(result));
