import {test, expect} from "vitest";
import {readFileSync} from "node:fs";
import {usageExport,usageTurn,exportTurn} from "./usage-export.js";
import {ABORT_PHASES,TURN_ABORT_REASONS} from "./telemetry.js";
const fixture = JSON.parse(readFileSync(new URL("./usage-v1.fixture.json",import.meta.url),"utf8"));
test("content-free usage contract",()=>{
  expect(usageExport.parse(fixture)).toEqual(fixture);
  const sprite = {...fixture, provider:"sprites", region:"global"};
  expect(usageExport.parse(sprite)).toEqual(sprite);
  for(const patch of [{inputTokens:-1},{costUsd:0},{prompt:"private"},{sessionRef:"raw"},{finishedAt:fixture.until}])
    expect(usageExport.safeParse({...fixture,turns:[{...fixture.turns[0],...patch}]}).success).toBe(false);
  for(const patch of [{schema:"v2"},{complete:false},{provider:"cloudflare"},{provider:"sprites"}])
    expect(usageExport.safeParse({...fixture,...patch}).success).toBe(false);
  const {turnId,devboxId,recipe,harness,status,startedAt,finishedAt,durationMs}=fixture.turns[0];
  expect(exportTurn({turnId,devboxId,recipe,harness,status,startedAt,finishedAt,durationMs,costUsd:0}))
    .toMatchObject({costUsd:0,currency:"USD",inputTokens:null});
  const aborted = {...fixture.turns[0],status:"aborted",errorClass:"aborted"};
  for(const patch of [{},...TURN_ABORT_REASONS.flatMap(abortReason=>ABORT_PHASES.map(abortPhase=>({abortReason,abortPhase})))])
    expect(usageTurn.parse({...aborted,...patch})).toEqual({...aborted,...patch});
  for(const patch of [{abortReason:"because"},{abortPhase:"done"}])
    expect(usageTurn.safeParse({...aborted,...patch}).success).toBe(false);
});
