// System design reference answers (reference.md): coach-mode interviewer only, and always in the evaluation packet.
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPacket } from "../server/evaluator.ts";
import { interviewerSystemPrompt } from "../server/interviewer.ts";
import { SESSIONS_DIR } from "../server/paths.ts";
import { getQuestion, loadQuestions } from "../server/questions.ts";
import * as S from "../server/sessions.ts";
import type { SessionState, Strictness } from "../shared/types.ts";

const ID = "ai-table-credits";
const MARKER = "# Reference answer: Credit Metering for AI Functions in a Data Table";
const created: SessionState[] = [];

function session(strictness: Strictness): SessionState {
  const s = S.createSession(ID, { provider: "claude", strictness, verbosity: "normal" });
  created.push(s);
  return s;
}

beforeAll(() => loadQuestions(true));
afterAll(() => {
  for (const s of created) fs.rmSync(path.join(SESSIONS_DIR, s.id), { recursive: true, force: true });
});

describe("design reference answers", () => {
  it("loads reference.md for system design questions only", () => {
    expect(getQuestion(ID).designReference).toContain(MARKER);
    expect(getQuestion("rate-limiter").designReference).toBeUndefined();
    expect(getQuestion("two-sum").designReference).toBeUndefined();
  });

  it("gives the reference to the interviewer in coach mode only", () => {
    const q = getQuestion(ID);
    const coach = interviewerSystemPrompt(q, session("coach"));
    expect(coach).toContain("REFERENCE ANSWER (coach mode only");
    expect(coach).toContain(MARKER);
    for (const mode of ["standard", "strict"] as const) expect(interviewerSystemPrompt(q, session(mode))).not.toContain(MARKER);
  });

  it("puts the reference in the evaluation packet in every mode", () => {
    const q = getQuestion(ID);
    const packet = buildPacket(q, session("strict"));
    expect(packet).toContain("## Reference answer");
    expect(packet).toContain(MARKER);
    expect(buildPacket(getQuestion("rate-limiter"), session("strict"))).not.toContain("## Reference answer");
  });
});
