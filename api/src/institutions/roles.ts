/**
 * Institution permissions and role templates, copied unchanged from web/src/lib/institutions.ts
 * (api/test/roles.test.ts checks the copy, and that the database's rls.role_permissions() agrees).
 * Teachers get no institution-wide permissions: they act through the classes they are assigned to.
 */

export const PERMISSIONS = [
  "institution.profile.update",
  "institution.members.read",
  "institution.members.invite",
  "institution.members.approve",
  "institution.members.revoke",
  "institution.roles.manage",
  "institution.structure.manage",
  "institution.classes.read",
  "institution.classes.create",
  "institution.classes.update",
  "institution.classes.assign_teacher",
  "institution.students.read",
  "institution.students.manage",
  "institution.students.verify_enrollment",
  "institution.guardians.review",
  "institution.announcements.publish",
  "institution.audit.read",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const p = <T extends string>(...names: T[]) => names.map((n) => `institution.${n}`) as Permission[];

/**
 * Institution-wide permissions per role. Teachers get none here: what they can do comes from
 * the classes they are assigned to. Roles for modules that don't exist yet carry no access.
 */
export const ROLE_TEMPLATES = {
  OWNER: { label: "Institution owner", permissions: [...PERMISSIONS] },
  PRINCIPAL: { label: "Principal / head of institution", permissions: PERMISSIONS.filter((x) => x !== "institution.roles.manage") },
  ACADEMIC_DIRECTOR: { label: "Academic director", permissions: p("members.read", "structure.manage", "classes.read", "classes.create", "classes.update", "classes.assign_teacher", "students.read", "announcements.publish") },
  DEPARTMENT_HEAD: { label: "Department head", permissions: p("members.read", "classes.read") },
  REGISTRAR: { label: "Registrar", permissions: p("members.read", "classes.read", "students.read", "students.manage", "students.verify_enrollment", "guardians.review") },
  ADMISSIONS_OFFICER: { label: "Admissions officer", permissions: p("classes.read", "students.read", "students.manage") },
  WELFARE_OFFICER: { label: "Student welfare officer", permissions: p("students.read", "guardians.review") },
  CLASS_TEACHER: { label: "Class teacher", permissions: [] as Permission[] },
  SUBJECT_TEACHER: { label: "Subject teacher", permissions: [] as Permission[] },
  EXAM_OFFICER: { label: "Examination officer", permissions: [] as Permission[] },
  ATTENDANCE_COORDINATOR: { label: "Attendance coordinator", permissions: [] as Permission[] },
  TIMETABLE_COORDINATOR: { label: "Timetable coordinator", permissions: [] as Permission[] },
  FINANCE_OFFICER: { label: "Finance officer", permissions: [] as Permission[] },
  ACCOUNTS_CLERK: { label: "Accounts clerk", permissions: [] as Permission[] },
  LIBRARIAN: { label: "Librarian", permissions: [] as Permission[] },
  TRANSPORT_COORDINATOR: { label: "Transport coordinator", permissions: [] as Permission[] },
  HOSTEL_ADMIN: { label: "Hostel administrator", permissions: [] as Permission[] },
  SUPPORT_STAFF: { label: "Support staff", permissions: [] as Permission[] },
} satisfies Record<string, { label: string; permissions: Permission[] }>;
export type RoleKey = keyof typeof ROLE_TEMPLATES;
export const ROLE_KEYS = Object.keys(ROLE_TEMPLATES) as RoleKey[];

export const permissionsOf = (roles: readonly string[]) =>
  new Set<Permission>(roles.flatMap((r): Permission[] => (r in ROLE_TEMPLATES ? ROLE_TEMPLATES[r as RoleKey].permissions : [])));
export const rolesWith = (perm: Permission) => ROLE_KEYS.filter((r) => (ROLE_TEMPLATES[r].permissions as Permission[]).includes(perm));

export const GUARDIAN_SCOPES = {
  CLASS: "Class and teachers",
  ANNOUNCEMENTS: "Announcements",
  RESOURCES: "Learning resources",
} as const;
export type GuardianScope = keyof typeof GUARDIAN_SCOPES;
