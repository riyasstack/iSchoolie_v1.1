/**
 * The institution journeys through the real interface, as different people in one demo workspace:
 * register → verify → workspace → staff → class → enrollment → guardian, then what each person
 * must not be able to open. With SCREENSHOTS=1 the key screens are saved to docs/screenshots.
 */
import { test, expect, type Page } from "@playwright/test";
import { api, openApp } from "./fixtures";

const PDF = { name: "registration.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 e2e evidence") };

async function become(page: Page, handle: string, path: string) {
  await api(page.request, "POST", "/session/actor", { handle });
  await page.goto(path);
  await expect(page.locator("#main")).toBeVisible({ timeout: 30_000 });
}
const dialog = (page: Page) => page.getByRole("dialog");
async function submit(page: Page, name: string) {
  await dialog(page).getByRole("button", { name, exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
}
async function code(page: Page) {
  const text = await page.getByTestId("one-time-code").innerText();
  await dialog(page).getByRole("button", { name: "Done" }).click();
  return text.trim();
}

/** The page never scrolls sideways, on a phone or a desktop; optionally keeps a picture. */
async function look(page: Page, name: string) {
  for (const [width, height] of [[390, 844], [1280, 900]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(250);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${name} at ${width}px`).toBeLessThanOrEqual(0);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `../docs/screenshots/institution-${name}-${width}.png` });
  }
}

test("an institution goes from application to a verified class with a student and a guardian", async ({ page }) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  // --- Registration
  await openApp(page, "/home");
  await become(page, "prof_lindqvist", "/home");
  await page.getByRole("button", { name: "Institutions" }).click();
  await page.getByRole("link", { name: "Register your institution" }).click();
  await page.getByRole("button", { name: "Start application" }).click();
  await expect(page).toHaveURL(/\/institutions\/applications\//);
  for (const [label, value] of [
    ["Registered name", "Harbour View School Trust"], ["Display name", "Harbour View School"], ["Description", "A fictional school for this test."], ["Official email", "office@harbour.example.org"], ["Official phone", "+44 20 7946 0958"],
    ["Address", "1 Quay Road"], ["City", "Bristol"], ["State or region", "England"], ["Country", "United Kingdom"],
    ["Your name", "Astrid Lindqvist"], ["Your position", "Head teacher"], ["Your work email", "head@harbour.example.org"], ["How you’re authorized to represent the institution", "Appointed by the governors."],
  ])
    await page.getByLabel(label, { exact: true }).fill(value);
  const submitButton = page.getByRole("button", { name: "Submit application" });
  await expect(submitButton).toBeDisabled();
  await page.locator('input[type="file"]').last().setInputFiles(PDF);
  await expect(page.getByRole("link", { name: "registration.pdf" })).toBeVisible();
  await page.getByLabel(/Everything here is accurate/).check();
  await look(page, "application");
  await submitButton.click();
  await expect(page.getByText("Waiting for a reviewer at iSchoolie.")).toBeVisible();

  // --- Verification: not public until approved, and closed to everyone but reviewers
  await become(page, "maya_learns", "/institutions");
  await expect(page.getByText("No verified institutions yet")).toBeVisible();
  await page.goto("/admin/institutions");
  await expect(page.getByText("Not found")).toBeVisible();
  await become(page, "ischoolie_team", "/admin/institutions");
  await page.getByRole("link", { name: /Harbour View School/ }).click();
  await page.getByRole("button", { name: "Start review" }).click();
  await look(page, "review");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await dialog(page).getByLabel("Why this is verified (internal)").fill("Registration document matches.");
  await submit(page, "Approve");
  await expect(page.getByText("Approved").first()).toBeVisible();

  // --- Workspace: structure, class, invitation
  await become(page, "prof_lindqvist", "/notifications");
  await page.getByText("Harbour View School is verified. Your institution workspace is ready.").click();
  await expect(page).toHaveURL(/\/workspace\/institution\//);
  const ws = new URL(page.url()).pathname;
  await look(page, "workspace");
  await page.getByRole("link", { name: "Add an academic year" }).click();
  await page.getByRole("button", { name: "Add academic year" }).click();
  await dialog(page).getByLabel("Name").fill("2026–2027");
  await dialog(page).getByLabel("Starts").fill("2026-08-01");
  await dialog(page).getByLabel("Ends").fill("2027-06-30");
  await submit(page, "Save");
  await expect(page.getByText("Current", { exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "Institution" }).getByRole("link", { name: "Classes and sections" }).click();
  await page.getByRole("button", { name: "Create class" }).click();
  await dialog(page).getByLabel("Grade or program year").fill("Grade 10");
  await dialog(page).getByLabel("Section").fill("A");
  await submit(page, "Create");
  await page.getByRole("link", { name: /Grade 10 – A/ }).click();
  const classUrl = new RegExp(`${ws}/classes/`);
  await expect(page).toHaveURL(classUrl);
  const classPath = new URL(page.url()).pathname;
  await page.getByRole("button", { name: "Activate class" }).click();
  await page.goto(`${ws}/members`);
  await page.getByRole("button", { name: "Invite staff" }).click();
  await dialog(page).getByLabel("iSchoolie username").fill("@chem_with_ana");
  await dialog(page).getByLabel("Position").fill("Chemistry teacher");
  await submit(page, "Send invitation");

  await become(page, "chem_with_ana", "/workspace");
  await page.getByRole("button", { name: "Accept" }).click();
  await expect(page.getByRole("link", { name: "Open", exact: true })).toBeVisible();

  await become(page, "prof_lindqvist", classPath);
  await page.getByRole("button", { name: "Assign teacher" }).click();
  await dialog(page).getByLabel("Staff member").selectOption({ label: await dialog(page).getByLabel("Staff member").locator("option", { hasText: "Chemistry teacher" }).innerText() });
  await submit(page, "Assign");
  await page.goto(`${ws}/students`);
  await page.getByRole("button", { name: "Add student" }).click();
  await dialog(page).getByLabel("Full name").fill("Maya Okafor");
  await dialog(page).getByLabel("Admission number").fill("HV-1");
  await dialog(page).getByLabel("Class").selectOption({ index: 1 });
  await dialog(page).getByLabel("Roll number").fill("4");
  await dialog(page).getByLabel("Date of birth").fill("2012-05-01");
  await submit(page, "Add");
  await expect(page.getByText("No account linked")).toBeVisible();

  // --- Enrollment: code from the class teacher, request, approval
  await become(page, "chem_with_ana", classPath);
  await expect(page.getByRole("navigation", { name: "Institution" }).getByRole("link", { name: "Staff and memberships" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Students" }).click();
  await page.getByRole("button", { name: "Manage Maya Okafor" }).click();
  await page.getByRole("menuitem", { name: "Create enrollment code" }).click();
  const studentCode = await code(page);

  await become(page, "maya_learns", "/institutions");
  await page.getByRole("link", { name: "Harbour View School" }).click();
  await expect(page.getByText("Verified institution", { exact: true })).toBeVisible();
  await look(page, "profile");
  await page.getByRole("button", { name: "I’m a student here" }).click();
  await dialog(page).getByLabel("Full name, as on school records").fill("Maya Okafor");
  await dialog(page).getByLabel("One-time code from your institution").fill(studentCode);
  await submit(page, "Send request");
  await page.goto("/workspace");
  await expect(page.getByText("Pending verification")).toBeVisible();

  await become(page, "chem_with_ana", classPath);
  await page.getByRole("tab", { name: "Enrollment requests" }).click();
  await expect(page.getByText("Code verified")).toBeVisible();
  await look(page, "enrollment");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await submit(page, "Approve");
  await expect(page.getByText("No requests waiting")).toBeVisible();

  await become(page, "maya_learns", "/workspace");
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Grade 10 – A" })).toBeVisible();
  await look(page, "student");

  // --- Guardian: invitation, acceptance, verification
  await become(page, "prof_lindqvist", `${ws}/students`);
  await page.getByRole("button", { name: "Manage Maya Okafor" }).click();
  await page.getByRole("menuitem", { name: "Invite a guardian" }).click();
  await dialog(page).getByLabel("Guardian’s name").fill("Omar Okafor");
  await dialog(page).getByLabel("Relationship").fill("Father");
  await dialog(page).getByLabel("Phone on record").fill("+44 20 7946 0000");
  await dialog(page).getByRole("button", { name: "Create invitation" }).click();
  const guardianCode = await code(page);

  await become(page, "omar_runs", "/workspace");
  await page.getByRole("button", { name: "I have a guardian code" }).click();
  await dialog(page).getByLabel("One-time code").fill(guardianCode);
  await dialog(page).getByLabel("Your relationship to the student").fill("Father");
  await dialog(page).getByLabel(/I am this student’s parent/).check();
  await submit(page, "Continue");
  await expect(page.getByText("Waiting for verification")).toBeVisible();
  await expect(page.getByText("Maya Okafor")).toHaveCount(0);

  await become(page, "prof_lindqvist", `${ws}/guardians`);
  await page.getByRole("button", { name: "Verify" }).click();
  await dialog(page).getByLabel(/I contacted them/).check();
  await dialog(page).getByLabel("How did you validate the relationship?").selectOption({ index: 1 });
  await submit(page, "Approve access");
  await look(page, "guardians");

  await become(page, "omar_runs", "/workspace");
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Maya Okafor" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Grade 10 – A" })).toBeVisible();

  // --- What people must not reach, by URL
  await page.goto(ws);
  await expect(page.getByText("Not found")).toBeVisible();
  await become(page, "amir_codes", "/workspace");
  await page.goto(classPath);
  await expect(page.getByText("Not found")).toBeVisible();

  // --- Suspension removes the page at once
  await become(page, "ischoolie_team", "/admin/institutions?queue=institutions");
  await page.getByRole("button", { name: "Suspend" }).click();
  await dialog(page).getByLabel("Reason").fill("Test");
  await submit(page, "Suspend");
  await become(page, "maya_learns", "/institutions/harbour-view-school");
  await expect(page.getByText("Not found")).toBeVisible();
  await become(page, "prof_lindqvist", ws);
  await expect(page.getByText("The workspace is read-only.")).toBeVisible();
  expect(errors).toEqual([]);
});

test("public institution pages work at every size and link to each other", async ({ page }) => {
  test.setTimeout(120_000);
  await openApp(page, "/institutions");
  await look(page, "directory");
  for (const path of ["/for-institutions", "/for-schools", "/for-colleges", "/institutions/verification", "/institutions/register", "/workspace"]) {
    await page.goto(path);
    await expect(page.locator("#main h1")).toBeVisible();
    await look(page, path === "/workspace" ? "my-workspaces" : path.slice(1).replace("/", "-"));
  }
  await page.goto("/feed");
  await expect(page).toHaveURL(/\/home$/);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Institutions" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("link", { name: "Discover institutions" })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: "../docs/screenshots/institution-menu-1280.png" });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("link", { name: "Discover institutions" })).toHaveCount(0);
});
