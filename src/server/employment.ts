// Employment, payroll and education. Payroll never creates money: it moves funds from an employer wallet via the ledger.
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import * as s from "@/db/schema";
import { AppError, addDays, detId, emit, requireBusiness, requireCitizen, type Tx, type W } from "./core";
import { ensureWallet, postLedger, walletOf } from "./economy";
import { remember } from "./memory";

type EmployerType = "business" | "institution";

async function employer(tx: Tx, w: W, type: EmployerType, id: string) {
  if (type === "business") {
    const b = await requireBusiness(tx, w.id, id);
    if (b.status !== "active") throw new AppError("EMPLOYER_NOT_ACTIVE", `Employer business is ${b.status}`, 409);
    return { name: b.name, walletOwner: "business" as const, authority: async (cid: string) => b.ownerCitizenId === cid };
  }
  const [i] = await tx.select().from(s.institutions).where(and(eq(s.institutions.id, id), eq(s.institutions.worldId, w.id)));
  if (!i) throw new AppError("INSTITUTION_NOT_FOUND", "Institution not found", 404);
  if (i.status !== "active") throw new AppError("EMPLOYER_NOT_ACTIVE", "Institution inactive", 409);
  return {
    name: i.name, walletOwner: "institution" as const,
    authority: async (cid: string) => (await tx.select({ id: s.institutionRoles.id }).from(s.institutionRoles)
      .where(and(eq(s.institutionRoles.institutionId, id), eq(s.institutionRoles.citizenId, cid), eq(s.institutionRoles.status, "active")))).length > 0,
  };
}

export async function postOpening(tx: Tx, w: W, i: { employerType: EmployerType; employerId: string; title: string; requiredSkill?: string; minSkillLevel?: number; requiredQualification?: string; salaryMinor: number; payFrequencyDays?: number; slots?: number; actorCitizenId?: string }) {
  const e = await employer(tx, w, i.employerType, i.employerId);
  if (i.actorCitizenId && !(await e.authority(i.actorCitizenId))) throw new AppError("NOT_AUTHORIZED", "Actor cannot post openings for this employer", 403);
  const [o] = await tx.insert(s.jobOpenings).values({
    worldId: w.id, employerType: i.employerType, employerId: i.employerId, title: i.title, requiredSkill: i.requiredSkill, minSkillLevel: i.minSkillLevel ?? 0,
    requiredQualification: i.requiredQualification, salaryMinor: i.salaryMinor, payFrequencyDays: i.payFrequencyDays ?? 7, slots: i.slots ?? 1, createdSimAt: w.simulatedAt,
  }).returning();
  const ev = await emit(tx, w, { type: "employment.opening_posted", payload: { openingId: o.id, employer: e.name, title: i.title, salaryMinor: i.salaryMinor, requiredSkill: i.requiredSkill ?? null, minSkillLevel: i.minSkillLevel ?? 0, requiredQualification: i.requiredQualification ?? null } });
  return { openingId: o.id, eventId: ev.id };
}

async function eligibility(tx: Tx, citizenId: string, o: typeof s.jobOpenings.$inferSelect) {
  const reasons: string[] = [];
  if (o.requiredSkill) {
    const [sk] = await tx.select().from(s.citizenSkills).where(and(eq(s.citizenSkills.citizenId, citizenId), eq(s.citizenSkills.skill, o.requiredSkill)));
    if ((sk?.level ?? 0) < o.minSkillLevel) reasons.push(`skill ${o.requiredSkill} ${sk?.level ?? 0} < required ${o.minSkillLevel}`);
  }
  if (o.requiredQualification) {
    const [q] = await tx.select().from(s.qualifications).where(and(eq(s.qualifications.citizenId, citizenId), eq(s.qualifications.code, o.requiredQualification), eq(s.qualifications.revoked, false)));
    if (!q) reasons.push(`missing qualification ${o.requiredQualification} (must be issued by an authorized institution)`);
  }
  return reasons;
}

export async function applyForJob(tx: Tx, w: W, i: { openingId: string; citizenId: string }) {
  const c = await requireCitizen(tx, w.id, i.citizenId);
  const [o] = await tx.select().from(s.jobOpenings).where(and(eq(s.jobOpenings.id, i.openingId), eq(s.jobOpenings.worldId, w.id)));
  if (!o) throw new AppError("OPENING_NOT_FOUND", "Job opening not found", 404);
  if (o.status !== "open") throw new AppError("OPENING_CLOSED", `Opening is ${o.status}`, 409);
  const [dup] = await tx.select({ id: s.jobApplications.id }).from(s.jobApplications).where(and(eq(s.jobApplications.openingId, o.id), eq(s.jobApplications.citizenId, c.id)));
  if (dup) throw new AppError("ALREADY_APPLIED", "Already applied to this opening", 409);
  // Deterministic assessment record: skill level plus a reproducible, id-derived component (no model involved).
  const [sk] = o.requiredSkill ? await tx.select().from(s.citizenSkills).where(and(eq(s.citizenSkills.citizenId, c.id), eq(s.citizenSkills.skill, o.requiredSkill))) : [];
  const jitter = parseInt(detId(o.id, c.id).slice(0, 4), 16) % 21;
  const score = Math.min(100, (sk?.level ?? 30) + 20 + jitter);
  const [a] = await tx.insert(s.jobApplications).values({
    worldId: w.id, openingId: o.id, citizenId: c.id, status: "assessed", assessmentScore: score,
    assessmentNote: `skill=${sk?.level ?? "n/a"} base+20 jitter=${jitter} (deterministic)`, createdSimAt: w.simulatedAt,
  }).returning();
  const ev = await emit(tx, w, { type: "employment.application_submitted", payload: { applicationId: a.id, openingId: o.id, citizenId: c.id, assessmentScore: score } });
  await remember(tx, w, c.id, { content: `Applied for job '${o.title}'.`, eventIds: [ev.id] });
  return { applicationId: a.id, assessmentScore: score, eventId: ev.id };
}

export async function decideApplication(tx: Tx, w: W, i: { applicationId: string; decision: "hire" | "reject"; reason: string; deciderCitizenId?: string }) {
  const [a] = await tx.select().from(s.jobApplications).where(and(eq(s.jobApplications.id, i.applicationId), eq(s.jobApplications.worldId, w.id))).for("update");
  if (!a) throw new AppError("APPLICATION_NOT_FOUND", "Application not found", 404);
  if (!["submitted", "assessed"].includes(a.status)) throw new AppError("INVALID_TRANSITION", `Application is already ${a.status}`, 409);
  const [o] = await tx.select().from(s.jobOpenings).where(eq(s.jobOpenings.id, a.openingId)).for("update");
  const e = await employer(tx, w, o.employerType as EmployerType, o.employerId);
  if (i.deciderCitizenId && !(await e.authority(i.deciderCitizenId))) throw new AppError("NOT_AUTHORIZED", "Decider has no authority for this employer", 403);
  if (i.deciderCitizenId === a.citizenId) throw new AppError("CONFLICT_OF_INTEREST", "Cannot decide own application", 422);
  if (i.decision === "reject") {
    await tx.update(s.jobApplications).set({ status: "rejected", decidedBy: i.deciderCitizenId, decisionReason: i.reason }).where(eq(s.jobApplications.id, a.id));
    const ev = await emit(tx, w, { type: "employment.application_rejected", payload: { applicationId: a.id, citizenId: a.citizenId, reason: i.reason } });
    await remember(tx, w, a.citizenId, { content: `Application for '${o.title}' was rejected: ${i.reason}`, eventIds: [ev.id] });
    return { status: "rejected", eventId: ev.id };
  }
  // Hire: every eligibility rule is re-validated at decision time.
  const c = await requireCitizen(tx, w.id, a.citizenId);
  if (o.status !== "open") throw new AppError("OPENING_CLOSED", `Opening is ${o.status}`, 409);
  const reasons = await eligibility(tx, c.id, o);
  if (reasons.length) throw new AppError("INELIGIBLE_APPLICANT", `Applicant is not eligible: ${reasons.join("; ")}`, 422, { reasons });
  const [active] = await tx.select({ id: s.employmentContracts.id }).from(s.employmentContracts).where(and(eq(s.employmentContracts.citizenId, c.id), eq(s.employmentContracts.employerId, o.employerId), inArray(s.employmentContracts.status, ["active", "on_leave"])));
  if (active) throw new AppError("ALREADY_EMPLOYED", "Citizen already employed by this employer", 409);
  const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.employmentContracts).where(and(eq(s.employmentContracts.openingId, o.id), inArray(s.employmentContracts.status, ["active", "on_leave"])));
  if (n >= o.slots) throw new AppError("NO_SLOTS", "No remaining slots", 409);
  const [k] = await tx.insert(s.employmentContracts).values({
    worldId: w.id, employerType: o.employerType, employerId: o.employerId, citizenId: c.id, openingId: o.id, title: o.title,
    salaryMinor: o.salaryMinor, payFrequencyDays: o.payFrequencyDays, startedAt: w.simulatedAt, nextPayAt: addDays(w.simulatedAt, o.payFrequencyDays),
  }).returning();
  await tx.update(s.jobApplications).set({ status: "hired", decidedBy: i.deciderCitizenId, decisionReason: i.reason }).where(eq(s.jobApplications.id, a.id));
  if (n + 1 >= o.slots) await tx.update(s.jobOpenings).set({ status: "filled" }).where(eq(s.jobOpenings.id, o.id));
  const ev = await emit(tx, w, { type: "employment.hired", payload: { contractId: k.id, citizenId: c.id, employer: e.name, employerType: o.employerType, employerId: o.employerId, title: o.title, salaryMinor: o.salaryMinor, payFrequencyDays: o.payFrequencyDays } });
  await remember(tx, w, c.id, { content: `Hired as ${o.title} by ${e.name}, salary ${o.salaryMinor} per ${o.payFrequencyDays} days.`, eventIds: [ev.id], importance: 4 });
  return { status: "hired", contractId: k.id, eventId: ev.id };
}

export async function endContract(tx: Tx, w: W, i: { contractId: string; kind: "resign" | "terminate"; reason: string; actorCitizenId?: string }) {
  const [k] = await tx.select().from(s.employmentContracts).where(and(eq(s.employmentContracts.id, i.contractId), eq(s.employmentContracts.worldId, w.id))).for("update");
  if (!k) throw new AppError("CONTRACT_NOT_FOUND", "Contract not found", 404);
  if (!["active", "on_leave"].includes(k.status)) throw new AppError("INVALID_TRANSITION", `Contract is already ${k.status}`, 409);
  if (i.kind === "resign" && i.actorCitizenId && i.actorCitizenId !== k.citizenId) throw new AppError("NOT_AUTHORIZED", "Only the employee can resign", 403);
  if (i.kind === "terminate" && i.actorCitizenId) {
    const e = await employer(tx, w, k.employerType as EmployerType, k.employerId).catch(() => null);
    if (!e || !(await e.authority(i.actorCitizenId))) throw new AppError("NOT_AUTHORIZED", "Only the employer can terminate", 403);
  }
  const status = i.kind === "resign" ? "resigned" : "terminated";
  await tx.update(s.employmentContracts).set({ status, endedAt: w.simulatedAt, endReason: i.reason }).where(eq(s.employmentContracts.id, k.id));
  const ev = await emit(tx, w, { type: `employment.${status}`, payload: { contractId: k.id, citizenId: k.citizenId, reason: i.reason } });
  await remember(tx, w, k.citizenId, { content: `Employment as ${k.title} ended (${status}): ${i.reason}`, eventIds: [ev.id], importance: 4 });
  return { contractId: k.id, status, eventId: ev.id };
}

export async function setLeave(tx: Tx, w: W, i: { contractId: string; onLeave: boolean }) {
  const [k] = await tx.select().from(s.employmentContracts).where(and(eq(s.employmentContracts.id, i.contractId), eq(s.employmentContracts.worldId, w.id))).for("update");
  if (!k) throw new AppError("CONTRACT_NOT_FOUND", "Contract not found", 404);
  const from = i.onLeave ? "active" : "on_leave";
  if (k.status !== from) throw new AppError("INVALID_TRANSITION", `Contract is ${k.status}; expected ${from}`, 409);
  await tx.update(s.employmentContracts).set({ status: i.onLeave ? "on_leave" : "active" }).where(eq(s.employmentContracts.id, k.id));
  const ev = await emit(tx, w, { type: i.onLeave ? "employment.leave_started" : "employment.leave_ended", payload: { contractId: k.id, citizenId: k.citizenId, note: "paid leave" } });
  return { contractId: k.id, status: i.onLeave ? "on_leave" : "active", eventId: ev.id };
}

/** Pay all due contracts (bounded). Only active/on_leave contracts are paid; terminated contracts never are. */
export async function runPayroll(tx: Tx, w: W, o: { limit?: number } = {}) {
  const due = await tx.select().from(s.employmentContracts).where(and(
    eq(s.employmentContracts.worldId, w.id), inArray(s.employmentContracts.status, ["active", "on_leave"]), lte(s.employmentContracts.nextPayAt, w.simulatedAt),
  )).orderBy(asc(s.employmentContracts.nextPayAt), asc(s.employmentContracts.id)).limit(o.limit ?? 100).for("update", { skipLocked: true });
  let paid = 0, arrears = 0, paidMinor = 0;
  for (const k of due) {
    let periods = 0, next = k.nextPayAt;
    while (next <= w.simulatedAt && periods < 4) {
      periods++;
      const funding = k.employerType === "business"
        ? await walletOf(tx, w.id, "business", k.employerId)
        : await ensureWallet(tx, w.id, "institution", k.employerId, "Institution wallet");
      const cw = await walletOf(tx, w.id, "citizen", k.citizenId);
      try {
        const txId = await postLedger(tx, w, { kind: "payroll", memo: `Salary ${k.title}`, entries: [{ walletId: funding.id, amount: -k.salaryMinor }, { walletId: cw.id, amount: k.salaryMinor }] });
        await tx.insert(s.payrollRuns).values({ worldId: w.id, contractId: k.id, periodEnd: next, amountMinor: k.salaryMinor, status: "paid", transactionId: txId, simulatedAt: w.simulatedAt });
        const ev = await emit(tx, w, { type: "payroll.paid", payload: { contractId: k.id, citizenId: k.citizenId, amountMinor: k.salaryMinor, periodEnd: next.toISOString(), transactionId: txId, fundedBy: { type: k.employerType, id: k.employerId } } });
        await remember(tx, w, k.citizenId, { content: `Received salary of ${k.salaryMinor} for ${k.title}.`, eventIds: [ev.id] });
        next = addDays(next, k.payFrequencyDays); paid++; paidMinor += k.salaryMinor;
      } catch (e) {
        if (!(e instanceof AppError) || !["INSUFFICIENT_FUNDS", "WALLET_FROZEN"].includes(e.code)) throw e;
        const [prior] = await tx.select({ id: s.payrollRuns.id }).from(s.payrollRuns).where(and(eq(s.payrollRuns.contractId, k.id), eq(s.payrollRuns.periodEnd, next), eq(s.payrollRuns.status, "arrears")));
        if (!prior) {
          await tx.insert(s.payrollRuns).values({ worldId: w.id, contractId: k.id, periodEnd: next, amountMinor: k.salaryMinor, status: "arrears", note: e.message, simulatedAt: w.simulatedAt });
          await emit(tx, w, { type: "payroll.arrears", payload: { contractId: k.id, citizenId: k.citizenId, amountMinor: k.salaryMinor, periodEnd: next.toISOString(), reason: e.code } });
        }
        arrears++; break;
      }
    }
    await tx.update(s.employmentContracts).set({ nextPayAt: next }).where(eq(s.employmentContracts.id, k.id));
  }
  return { contractsProcessed: due.length, paid, arrears, paidMinor };
}

// ───────── education ─────────
export async function createCourse(tx: Tx, w: W, i: { institutionId: string; code: string; title: string; skill: string; levelGrant?: number; requiredHours?: number; feeMinor?: number; passScore?: number; qualificationCode?: string }) {
  const [inst] = await tx.select().from(s.institutions).where(and(eq(s.institutions.id, i.institutionId), eq(s.institutions.worldId, w.id)));
  if (!inst) throw new AppError("INSTITUTION_NOT_FOUND", "Institution not found", 404);
  if (inst.kind !== "school") throw new AppError("NOT_AUTHORIZED", "Only a school institution can issue courses and qualifications", 403);
  const [c] = await tx.insert(s.courses).values({ worldId: w.id, institutionId: inst.id, code: i.code, title: i.title, skill: i.skill, levelGrant: i.levelGrant ?? 10, requiredHours: i.requiredHours ?? 8, feeMinor: i.feeMinor ?? 0, passScore: i.passScore ?? 60, qualificationCode: i.qualificationCode }).returning();
  await ensureWallet(tx, w.id, "institution", inst.id, `${inst.name} wallet`);
  const ev = await emit(tx, w, { type: "education.course_created", payload: { courseId: c.id, code: i.code, institution: inst.name } });
  return { courseId: c.id, eventId: ev.id };
}
export async function enroll(tx: Tx, w: W, i: { courseId: string; citizenId: string }) {
  const c = await requireCitizen(tx, w.id, i.citizenId);
  const [course] = await tx.select().from(s.courses).where(and(eq(s.courses.id, i.courseId), eq(s.courses.worldId, w.id)));
  if (!course) throw new AppError("COURSE_NOT_FOUND", "Course not found", 404);
  const [open] = await tx.select({ id: s.enrollments.id }).from(s.enrollments).where(and(eq(s.enrollments.courseId, course.id), eq(s.enrollments.citizenId, c.id), eq(s.enrollments.status, "enrolled")));
  if (open) throw new AppError("ALREADY_ENROLLED", "Already enrolled", 409);
  if (course.feeMinor > 0) {
    const iw = await ensureWallet(tx, w.id, "institution", course.institutionId, "Institution wallet");
    const cw = await walletOf(tx, w.id, "citizen", c.id);
    await postLedger(tx, w, { kind: "tuition", memo: `Tuition ${course.code}`, entries: [{ walletId: cw.id, amount: -course.feeMinor }, { walletId: iw.id, amount: course.feeMinor }] });
  }
  const [e] = await tx.insert(s.enrollments).values({ worldId: w.id, courseId: course.id, citizenId: c.id, enrolledAt: w.simulatedAt }).returning();
  const ev = await emit(tx, w, { type: "education.enrolled", payload: { enrollmentId: e.id, courseId: course.id, citizenId: c.id, feeMinor: course.feeMinor } });
  await remember(tx, w, c.id, { content: `Enrolled in ${course.title}.`, eventIds: [ev.id] });
  return { enrollmentId: e.id, eventId: ev.id };
}
export async function study(tx: Tx, w: W, i: { enrollmentId: string; citizenId: string; hours: number }) {
  if (!Number.isInteger(i.hours) || i.hours < 1 || i.hours > 8) throw new AppError("INVALID_HOURS", "Study hours must be 1..8 per session");
  await requireCitizen(tx, w.id, i.citizenId);
  const [e] = await tx.select().from(s.enrollments).where(and(eq(s.enrollments.id, i.enrollmentId), eq(s.enrollments.citizenId, i.citizenId))).for("update");
  if (!e || e.status !== "enrolled") throw new AppError("NOT_ENROLLED", "No open enrollment", 409);
  await tx.update(s.enrollments).set({ studyHours: e.studyHours + i.hours }).where(eq(s.enrollments.id, e.id));
  const ev = await emit(tx, w, { type: "education.studied", visibility: "restricted", payload: { enrollmentId: e.id, hours: i.hours, totalHours: e.studyHours + i.hours } });
  return { totalHours: e.studyHours + i.hours, eventId: ev.id };
}
/** Assessment is deterministic. Skill progression and qualification issuance happen only here, by the course's institution. */
export async function assess(tx: Tx, w: W, i: { enrollmentId: string }) {
  const [e] = await tx.select().from(s.enrollments).where(and(eq(s.enrollments.id, i.enrollmentId), eq(s.enrollments.worldId, w.id))).for("update");
  if (!e || e.status !== "enrolled") throw new AppError("NOT_ENROLLED", "No open enrollment", 409);
  const [course] = await tx.select().from(s.courses).where(eq(s.courses.id, e.courseId));
  if (e.studyHours < course.requiredHours) throw new AppError("INSUFFICIENT_STUDY", `Needs ${course.requiredHours} study hours (has ${e.studyHours})`, 422);
  const jitter = parseInt(detId(e.id, "assess").slice(0, 4), 16) % 21 - 10;
  const score = Math.max(0, Math.min(100, 55 + Math.min(e.studyHours, course.requiredHours * 2) * 20 / course.requiredHours + jitter));
  const passed = score >= course.passScore;
  await tx.update(s.enrollments).set({ status: passed ? "passed" : "failed", score: Math.round(score), assessedAt: w.simulatedAt }).where(eq(s.enrollments.id, e.id));
  let newLevel: number | null = null;
  if (passed) {
    const [sk] = await tx.select().from(s.citizenSkills).where(and(eq(s.citizenSkills.citizenId, e.citizenId), eq(s.citizenSkills.skill, course.skill)));
    newLevel = Math.min(100, (sk?.level ?? 0) + course.levelGrant);
    await tx.insert(s.citizenSkills).values({ worldId: w.id, citizenId: e.citizenId, skill: course.skill, level: newLevel, provenance: "course" })
      .onConflictDoUpdate({ target: [s.citizenSkills.citizenId, s.citizenSkills.skill], set: { level: newLevel, provenance: "course", updatedAt: new Date() } });
    if (course.qualificationCode)
      await tx.insert(s.qualifications).values({ worldId: w.id, citizenId: e.citizenId, code: course.qualificationCode, issuerInstitutionId: course.institutionId, basis: "course_assessment", basisRef: e.id, issuedAt: w.simulatedAt }).onConflictDoNothing();
  }
  const ev = await emit(tx, w, { type: passed ? "education.passed" : "education.failed", payload: { enrollmentId: e.id, citizenId: e.citizenId, courseId: course.id, score: Math.round(score), skill: course.skill, newLevel, qualification: passed ? course.qualificationCode ?? null : null, issuerInstitutionId: course.institutionId } });
  await remember(tx, w, e.citizenId, { content: passed ? `Passed ${course.title} (score ${Math.round(score)}).` : `Failed ${course.title} (score ${Math.round(score)}).`, eventIds: [ev.id], importance: 3 });
  return { passed, score: Math.round(score), newLevel, eventId: ev.id };
}
