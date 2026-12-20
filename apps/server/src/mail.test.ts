import { describe, expect, it } from "vitest";
import nodemailer from "nodemailer";
import { smtpConfigFromEnv, smtpMailer } from "./mail.ts";
import { SqliteD1 } from "./sqlite.ts";
import { SqliteAnalytics, ensureAnalyticsTable } from "./analytics.ts";
import { emitRunTerminal } from "../../worker/src/analytics.ts";

describe("smtpConfigFromEnv", () => {
  it("is off without SMTP_HOST and defaults to STARTTLS on 587", () => {
    expect(smtpConfigFromEnv({})).toBeNull();
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.test", SMTP_USER: "u", SMTP_PASS: "p" })).toEqual({
      host: "smtp.example.test", port: 587, secure: false, user: "u", pass: "p",
    });
    expect(smtpConfigFromEnv({ SMTP_HOST: "h", SMTP_SECURE: "1" })?.port).toBe(465);
    expect(() => smtpConfigFromEnv({ SMTP_HOST: "h", SMTP_PORT: "nope" })).toThrow(/SMTP_PORT/);
  });
});

describe("smtpMailer", () => {
  it("maps the send_email builder onto an SMTP message", async () => {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const mailer = smtpMailer({ host: "unused", port: 587, secure: false }, transport);
    const info = (await mailer.send({
      from: { name: "Flare \"CI\"", email: "ci@example.test" },
      to: ["a@example.test", { name: "B", email: "b@example.test" }],
      subject: "Run failed",
      text: "details",
    })) as { message: string };
    const msg = JSON.parse(info.message) as { from: { address: string; name: string }; to: { address: string }[]; subject: string; text: string };
    expect(msg.from).toEqual({ address: "ci@example.test", name: "Flare CI" });
    expect(msg.to.map((t) => t.address)).toEqual(["a@example.test", "b@example.test"]);
    expect(msg.subject).toBe("Run failed");
    expect(msg.text).toBe("details");
  });
});

describe("SqliteAnalytics", () => {
  it("stores the worker's own datapoints and prunes old rows", () => {
    const db = new SqliteD1(":memory:");
    ensureAnalyticsTable(db);
    const clock = { t: 100 * 86_400_000 };
    const sink = new SqliteAnalytics(db, () => clock.t);
    sink.writeDataPoint({ indexes: ["job.terminal"], blobs: ["o/r", null], doubles: [1, 2.5] });
    const row = db.statement("SELECT event, blobs, doubles FROM node_analytics").get() as Record<string, string>;
    expect(row).toEqual({ event: "job.terminal", blobs: '["o/r",null]', doubles: "[1,2.5]" });
    emitRunTerminal(sink, { repo: "o/r", runId: "r1", event: "push", status: "success", durationMs: 1200, jobCount: 3 });
    const n = db.statement("SELECT COUNT(*) AS n FROM node_analytics WHERE event = 'run.terminal'").get() as { n: number };
    expect(n.n).toBe(1);
    clock.t += 91 * 86_400_000;
    expect(sink.prune()).toBe(2);
    db.close();
    // Closed DB: writes must swallow, never throw into CI paths.
    expect(() => sink.writeDataPoint({ indexes: ["x"] })).not.toThrow();
  });
});
