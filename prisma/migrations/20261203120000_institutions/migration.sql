-- CreateEnum
CREATE TYPE "InstitutionType" AS ENUM ('SCHOOL', 'COLLEGE', 'UNIVERSITY', 'COACHING', 'TRAINING', 'OTHER');

-- CreateEnum
CREATE TYPE "InstitutionStatus" AS ENUM ('VERIFIED', 'SUSPENDED', 'REVOKED');

-- CreateEnum
CREATE TYPE "PlatformRole" AS ENUM ('REVIEWER', 'ADMIN');

-- CreateEnum
CREATE TYPE "ApplicationKind" AS ENUM ('NEW', 'OWNERSHIP_CLAIM');

-- CreateEnum
CREATE TYPE "ApplicationStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'MORE_INFO', 'APPROVED', 'REJECTED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "MembershipStatus" AS ENUM ('INVITED', 'REQUESTED', 'ACTIVE', 'REJECTED', 'DECLINED', 'SUSPENDED', 'REVOKED', 'LEFT');

-- CreateEnum
CREATE TYPE "ClassStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "AssignmentKind" AS ENUM ('CLASS_TEACHER', 'SUBJECT_TEACHER');

-- CreateEnum
CREATE TYPE "StudentStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "ClaimStatus" AS ENUM ('PENDING', 'NEEDS_INFO', 'APPROVED', 'REJECTED', 'DUPLICATE', 'CANCELED');

-- CreateEnum
CREATE TYPE "GuardianLinkStatus" AS ENUM ('REQUESTED', 'INVITED', 'PENDING_REVIEW', 'ACTIVE', 'REJECTED', 'REVOKED');

-- CreateEnum
CREATE TYPE "AnnouncementAudience" AS ENUM ('PUBLIC', 'STAFF', 'MEMBERS', 'CLASS');

-- AlterEnum
ALTER TYPE "MediaScope" ADD VALUE 'INSTITUTION';

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'INSTITUTION';

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "href" TEXT,
ADD COLUMN     "text" TEXT;

-- CreateTable
CREATE TABLE "PlatformGrant" (
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "PlatformRole" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformGrant_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "Institution" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "type" "InstitutionType" NOT NULL,
    "status" "InstitutionStatus" NOT NULL DEFAULT 'VERIFIED',
    "legalName" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameLower" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "website" TEXT NOT NULL DEFAULT '',
    "publicEmail" TEXT NOT NULL DEFAULT '',
    "publicPhone" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "programsOffered" TEXT[],
    "logoMediaId" TEXT,
    "coverMediaId" TEXT,
    "officialUserId" TEXT,
    "acceptsStaffRequests" BOOLEAN NOT NULL DEFAULT true,
    "acceptsEnrollmentClaims" BOOLEAN NOT NULL DEFAULT true,
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Institution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstitutionApplication" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "applicantId" TEXT NOT NULL,
    "kind" "ApplicationKind" NOT NULL DEFAULT 'NEW',
    "status" "ApplicationStatus" NOT NULL DEFAULT 'DRAFT',
    "type" "InstitutionType" NOT NULL DEFAULT 'SCHOOL',
    "legalName" TEXT NOT NULL DEFAULT '',
    "name" TEXT NOT NULL DEFAULT '',
    "website" TEXT NOT NULL DEFAULT '',
    "officialEmail" TEXT NOT NULL DEFAULT '',
    "officialPhone" TEXT NOT NULL DEFAULT '',
    "address" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL DEFAULT '',
    "state" TEXT NOT NULL DEFAULT '',
    "country" TEXT NOT NULL DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '',
    "logoMediaId" TEXT,
    "repName" TEXT NOT NULL DEFAULT '',
    "repPosition" TEXT NOT NULL DEFAULT '',
    "repEmail" TEXT NOT NULL DEFAULT '',
    "repPhone" TEXT NOT NULL DEFAULT '',
    "repAuthority" TEXT NOT NULL DEFAULT '',
    "acknowledgedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "reviewerId" TEXT,
    "reviewMessage" TEXT NOT NULL DEFAULT '',
    "decidedAt" TIMESTAMP(3),
    "institutionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstitutionApplication_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VerificationEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "applicationId" TEXT,
    "institutionId" TEXT,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "internal" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VerificationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrivateFile" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT '',
    "applicationId" TEXT,
    "guardianLinkId" TEXT,
    "resourceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrivateFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstitutionMembership" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "MembershipStatus" NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "professionalName" TEXT NOT NULL DEFAULT '',
    "subjects" TEXT[],
    "qualifications" TEXT NOT NULL DEFAULT '',
    "experience" TEXT NOT NULL DEFAULT '',
    "message" TEXT NOT NULL DEFAULT '',
    "invitedById" TEXT,
    "reviewedById" TEXT,
    "reviewNote" TEXT NOT NULL DEFAULT '',
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstitutionMembership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstitutionRoleGrant" (
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "grantedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstitutionRoleGrant_pkey" PRIMARY KEY ("membershipId","role")
);

-- CreateTable
CREATE TABLE "AcademicYear" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startsOn" DATE NOT NULL,
    "endsOn" DATE NOT NULL,
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AcademicYear_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AcademicTerm" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "yearId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startsOn" DATE NOT NULL,
    "endsOn" DATE NOT NULL,

    CONSTRAINT "AcademicTerm_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Department" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AcademicProgram" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "departmentId" TEXT,
    "name" TEXT NOT NULL,

    CONSTRAINT "AcademicProgram_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subject" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "departmentId" TEXT,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "Subject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClassSection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "yearId" TEXT NOT NULL,
    "programId" TEXT,
    "grade" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "status" "ClassStatus" NOT NULL DEFAULT 'DRAFT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClassSection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeacherAssignment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "classId" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "kind" "AssignmentKind" NOT NULL,
    "subjectId" TEXT,
    "assignedById" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "TeacherAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StudentRecord" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "admissionNo" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "birthDate" DATE,
    "status" "StudentStatus" NOT NULL DEFAULT 'ACTIVE',
    "userId" TEXT,
    "linkedAt" TIMESTAMP(3),
    "claimCodeHash" TEXT,
    "claimCodeExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StudentRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StudentEnrollment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "classId" TEXT NOT NULL,
    "rollNumber" TEXT NOT NULL DEFAULT '',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "endReason" TEXT,

    CONSTRAINT "StudentEnrollment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EnrollmentClaim" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "classId" TEXT,
    "fullName" TEXT NOT NULL,
    "admissionNo" TEXT NOT NULL DEFAULT '',
    "rollNumber" TEXT NOT NULL DEFAULT '',
    "note" TEXT NOT NULL DEFAULT '',
    "status" "ClaimStatus" NOT NULL DEFAULT 'PENDING',
    "studentId" TEXT,
    "codeVerified" BOOLEAN NOT NULL DEFAULT false,
    "method" TEXT,
    "escalated" BOOLEAN NOT NULL DEFAULT false,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "reviewedById" TEXT,
    "reviewMessage" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EnrollmentClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GuardianLink" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "guardianId" TEXT,
    "status" "GuardianLinkStatus" NOT NULL,
    "guardianName" TEXT NOT NULL,
    "relationship" TEXT NOT NULL,
    "phone" TEXT NOT NULL DEFAULT '',
    "email" TEXT NOT NULL DEFAULT '',
    "codeHash" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "requestedById" TEXT NOT NULL,
    "contactMethod" TEXT,
    "contactVerifiedAt" TIMESTAMP(3),
    "relationshipMethod" TEXT,
    "guardianConsentAt" TIMESTAMP(3),
    "studentConsentAt" TIMESTAMP(3),
    "scopes" TEXT[],
    "reviewedById" TEXT,
    "reviewMessage" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GuardianLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsentEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "guardianLinkId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "party" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "version" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsentEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstitutionAnnouncement" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "audience" "AnnouncementAudience" NOT NULL,
    "classId" TEXT,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstitutionAnnouncement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClassResource" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT NOT NULL,
    "classId" TEXT NOT NULL,
    "subjectId" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "url" TEXT NOT NULL DEFAULT '',
    "addedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClassResource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "institutionId" TEXT,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlatformGrant_workspaceId_userId_key" ON "PlatformGrant"("workspaceId", "userId");

-- CreateIndex
CREATE INDEX "Institution_workspaceId_status_nameLower_idx" ON "Institution"("workspaceId", "status", "nameLower");

-- CreateIndex
CREATE INDEX "Institution_nameLower_trgm_idx" ON "Institution" USING GIN ("nameLower" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "Institution_workspaceId_id_key" ON "Institution"("workspaceId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Institution_workspaceId_slug_key" ON "Institution"("workspaceId", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "Institution_workspaceId_officialUserId_key" ON "Institution"("workspaceId", "officialUserId");

-- CreateIndex
CREATE INDEX "InstitutionApplication_workspaceId_status_submittedAt_idx" ON "InstitutionApplication"("workspaceId", "status", "submittedAt");

-- CreateIndex
CREATE INDEX "InstitutionApplication_workspaceId_applicantId_idx" ON "InstitutionApplication"("workspaceId", "applicantId");

-- CreateIndex
CREATE UNIQUE INDEX "InstitutionApplication_workspaceId_id_key" ON "InstitutionApplication"("workspaceId", "id");

-- CreateIndex
CREATE INDEX "VerificationEvent_workspaceId_applicationId_createdAt_idx" ON "VerificationEvent"("workspaceId", "applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "VerificationEvent_workspaceId_institutionId_createdAt_idx" ON "VerificationEvent"("workspaceId", "institutionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PrivateFile_resourceId_key" ON "PrivateFile"("resourceId");

-- CreateIndex
CREATE INDEX "PrivateFile_workspaceId_applicationId_idx" ON "PrivateFile"("workspaceId", "applicationId");

-- CreateIndex
CREATE INDEX "PrivateFile_workspaceId_guardianLinkId_idx" ON "PrivateFile"("workspaceId", "guardianLinkId");

-- CreateIndex
CREATE UNIQUE INDEX "PrivateFile_workspaceId_resourceId_key" ON "PrivateFile"("workspaceId", "resourceId");

-- CreateIndex
CREATE INDEX "InstitutionMembership_workspaceId_userId_idx" ON "InstitutionMembership"("workspaceId", "userId");

-- CreateIndex
CREATE INDEX "InstitutionMembership_institutionId_status_idx" ON "InstitutionMembership"("institutionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "InstitutionMembership_institutionId_userId_key" ON "InstitutionMembership"("institutionId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "InstitutionMembership_institutionId_id_key" ON "InstitutionMembership"("institutionId", "id");

-- CreateIndex
CREATE INDEX "InstitutionRoleGrant_institutionId_role_idx" ON "InstitutionRoleGrant"("institutionId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "AcademicYear_institutionId_id_key" ON "AcademicYear"("institutionId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AcademicYear_institutionId_name_key" ON "AcademicYear"("institutionId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "AcademicTerm_yearId_name_key" ON "AcademicTerm"("yearId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Department_institutionId_id_key" ON "Department"("institutionId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Department_institutionId_name_key" ON "Department"("institutionId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "AcademicProgram_institutionId_id_key" ON "AcademicProgram"("institutionId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AcademicProgram_institutionId_name_key" ON "AcademicProgram"("institutionId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Subject_institutionId_id_key" ON "Subject"("institutionId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Subject_institutionId_name_key" ON "Subject"("institutionId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "ClassSection_institutionId_id_key" ON "ClassSection"("institutionId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ClassSection_yearId_grade_section_key" ON "ClassSection"("yearId", "grade", "section");

-- CreateIndex
CREATE INDEX "TeacherAssignment_institutionId_classId_idx" ON "TeacherAssignment"("institutionId", "classId");

-- CreateIndex
CREATE INDEX "TeacherAssignment_membershipId_idx" ON "TeacherAssignment"("membershipId");

-- CreateIndex
CREATE UNIQUE INDEX "StudentRecord_claimCodeHash_key" ON "StudentRecord"("claimCodeHash");

-- CreateIndex
CREATE INDEX "StudentRecord_workspaceId_userId_idx" ON "StudentRecord"("workspaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "StudentRecord_institutionId_id_key" ON "StudentRecord"("institutionId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "StudentRecord_institutionId_admissionNo_key" ON "StudentRecord"("institutionId", "admissionNo");

-- CreateIndex
CREATE UNIQUE INDEX "StudentRecord_institutionId_userId_key" ON "StudentRecord"("institutionId", "userId");

-- CreateIndex
CREATE INDEX "StudentEnrollment_institutionId_classId_idx" ON "StudentEnrollment"("institutionId", "classId");

-- CreateIndex
CREATE INDEX "StudentEnrollment_studentId_idx" ON "StudentEnrollment"("studentId");

-- CreateIndex
CREATE INDEX "EnrollmentClaim_institutionId_status_idx" ON "EnrollmentClaim"("institutionId", "status");

-- CreateIndex
CREATE INDEX "EnrollmentClaim_workspaceId_userId_idx" ON "EnrollmentClaim"("workspaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "GuardianLink_codeHash_key" ON "GuardianLink"("codeHash");

-- CreateIndex
CREATE INDEX "GuardianLink_institutionId_status_idx" ON "GuardianLink"("institutionId", "status");

-- CreateIndex
CREATE INDEX "GuardianLink_studentId_idx" ON "GuardianLink"("studentId");

-- CreateIndex
CREATE INDEX "GuardianLink_workspaceId_guardianId_idx" ON "GuardianLink"("workspaceId", "guardianId");

-- CreateIndex
CREATE UNIQUE INDEX "GuardianLink_workspaceId_id_key" ON "GuardianLink"("workspaceId", "id");

-- CreateIndex
CREATE INDEX "ConsentEvent_guardianLinkId_idx" ON "ConsentEvent"("guardianLinkId");

-- CreateIndex
CREATE INDEX "InstitutionAnnouncement_institutionId_audience_createdAt_idx" ON "InstitutionAnnouncement"("institutionId", "audience", "createdAt");

-- CreateIndex
CREATE INDEX "InstitutionAnnouncement_classId_idx" ON "InstitutionAnnouncement"("classId");

-- CreateIndex
CREATE INDEX "ClassResource_classId_createdAt_idx" ON "ClassResource"("classId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ClassResource_workspaceId_id_key" ON "ClassResource"("workspaceId", "id");

-- CreateIndex
CREATE INDEX "AuditEvent_workspaceId_institutionId_createdAt_idx" ON "AuditEvent"("workspaceId", "institutionId", "createdAt");

-- AddForeignKey
ALTER TABLE "PlatformGrant" ADD CONSTRAINT "PlatformGrant_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformGrant" ADD CONSTRAINT "PlatformGrant_workspaceId_userId_fkey" FOREIGN KEY ("workspaceId", "userId") REFERENCES "User"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Institution" ADD CONSTRAINT "Institution_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Institution" ADD CONSTRAINT "Institution_workspaceId_officialUserId_fkey" FOREIGN KEY ("workspaceId", "officialUserId") REFERENCES "User"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionApplication" ADD CONSTRAINT "InstitutionApplication_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionApplication" ADD CONSTRAINT "InstitutionApplication_workspaceId_applicantId_fkey" FOREIGN KEY ("workspaceId", "applicantId") REFERENCES "User"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionApplication" ADD CONSTRAINT "InstitutionApplication_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationEvent" ADD CONSTRAINT "VerificationEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationEvent" ADD CONSTRAINT "VerificationEvent_workspaceId_applicationId_fkey" FOREIGN KEY ("workspaceId", "applicationId") REFERENCES "InstitutionApplication"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationEvent" ADD CONSTRAINT "VerificationEvent_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrivateFile" ADD CONSTRAINT "PrivateFile_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrivateFile" ADD CONSTRAINT "PrivateFile_workspaceId_applicationId_fkey" FOREIGN KEY ("workspaceId", "applicationId") REFERENCES "InstitutionApplication"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrivateFile" ADD CONSTRAINT "PrivateFile_workspaceId_guardianLinkId_fkey" FOREIGN KEY ("workspaceId", "guardianLinkId") REFERENCES "GuardianLink"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrivateFile" ADD CONSTRAINT "PrivateFile_workspaceId_resourceId_fkey" FOREIGN KEY ("workspaceId", "resourceId") REFERENCES "ClassResource"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionMembership" ADD CONSTRAINT "InstitutionMembership_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionMembership" ADD CONSTRAINT "InstitutionMembership_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionMembership" ADD CONSTRAINT "InstitutionMembership_workspaceId_userId_fkey" FOREIGN KEY ("workspaceId", "userId") REFERENCES "User"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionRoleGrant" ADD CONSTRAINT "InstitutionRoleGrant_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionRoleGrant" ADD CONSTRAINT "InstitutionRoleGrant_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionRoleGrant" ADD CONSTRAINT "InstitutionRoleGrant_institutionId_membershipId_fkey" FOREIGN KEY ("institutionId", "membershipId") REFERENCES "InstitutionMembership"("institutionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicYear" ADD CONSTRAINT "AcademicYear_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicYear" ADD CONSTRAINT "AcademicYear_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicTerm" ADD CONSTRAINT "AcademicTerm_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicTerm" ADD CONSTRAINT "AcademicTerm_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicTerm" ADD CONSTRAINT "AcademicTerm_institutionId_yearId_fkey" FOREIGN KEY ("institutionId", "yearId") REFERENCES "AcademicYear"("institutionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Department" ADD CONSTRAINT "Department_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Department" ADD CONSTRAINT "Department_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicProgram" ADD CONSTRAINT "AcademicProgram_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicProgram" ADD CONSTRAINT "AcademicProgram_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademicProgram" ADD CONSTRAINT "AcademicProgram_institutionId_departmentId_fkey" FOREIGN KEY ("institutionId", "departmentId") REFERENCES "Department"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subject" ADD CONSTRAINT "Subject_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subject" ADD CONSTRAINT "Subject_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subject" ADD CONSTRAINT "Subject_institutionId_departmentId_fkey" FOREIGN KEY ("institutionId", "departmentId") REFERENCES "Department"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassSection" ADD CONSTRAINT "ClassSection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassSection" ADD CONSTRAINT "ClassSection_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassSection" ADD CONSTRAINT "ClassSection_institutionId_yearId_fkey" FOREIGN KEY ("institutionId", "yearId") REFERENCES "AcademicYear"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassSection" ADD CONSTRAINT "ClassSection_institutionId_programId_fkey" FOREIGN KEY ("institutionId", "programId") REFERENCES "AcademicProgram"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeacherAssignment" ADD CONSTRAINT "TeacherAssignment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeacherAssignment" ADD CONSTRAINT "TeacherAssignment_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeacherAssignment" ADD CONSTRAINT "TeacherAssignment_institutionId_classId_fkey" FOREIGN KEY ("institutionId", "classId") REFERENCES "ClassSection"("institutionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeacherAssignment" ADD CONSTRAINT "TeacherAssignment_institutionId_membershipId_fkey" FOREIGN KEY ("institutionId", "membershipId") REFERENCES "InstitutionMembership"("institutionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeacherAssignment" ADD CONSTRAINT "TeacherAssignment_institutionId_subjectId_fkey" FOREIGN KEY ("institutionId", "subjectId") REFERENCES "Subject"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudentRecord" ADD CONSTRAINT "StudentRecord_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudentRecord" ADD CONSTRAINT "StudentRecord_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudentRecord" ADD CONSTRAINT "StudentRecord_workspaceId_userId_fkey" FOREIGN KEY ("workspaceId", "userId") REFERENCES "User"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudentEnrollment" ADD CONSTRAINT "StudentEnrollment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudentEnrollment" ADD CONSTRAINT "StudentEnrollment_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudentEnrollment" ADD CONSTRAINT "StudentEnrollment_institutionId_studentId_fkey" FOREIGN KEY ("institutionId", "studentId") REFERENCES "StudentRecord"("institutionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudentEnrollment" ADD CONSTRAINT "StudentEnrollment_institutionId_classId_fkey" FOREIGN KEY ("institutionId", "classId") REFERENCES "ClassSection"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnrollmentClaim" ADD CONSTRAINT "EnrollmentClaim_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnrollmentClaim" ADD CONSTRAINT "EnrollmentClaim_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnrollmentClaim" ADD CONSTRAINT "EnrollmentClaim_workspaceId_userId_fkey" FOREIGN KEY ("workspaceId", "userId") REFERENCES "User"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnrollmentClaim" ADD CONSTRAINT "EnrollmentClaim_institutionId_classId_fkey" FOREIGN KEY ("institutionId", "classId") REFERENCES "ClassSection"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnrollmentClaim" ADD CONSTRAINT "EnrollmentClaim_institutionId_studentId_fkey" FOREIGN KEY ("institutionId", "studentId") REFERENCES "StudentRecord"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GuardianLink" ADD CONSTRAINT "GuardianLink_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GuardianLink" ADD CONSTRAINT "GuardianLink_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GuardianLink" ADD CONSTRAINT "GuardianLink_institutionId_studentId_fkey" FOREIGN KEY ("institutionId", "studentId") REFERENCES "StudentRecord"("institutionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GuardianLink" ADD CONSTRAINT "GuardianLink_workspaceId_guardianId_fkey" FOREIGN KEY ("workspaceId", "guardianId") REFERENCES "User"("workspaceId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsentEvent" ADD CONSTRAINT "ConsentEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsentEvent" ADD CONSTRAINT "ConsentEvent_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsentEvent" ADD CONSTRAINT "ConsentEvent_workspaceId_guardianLinkId_fkey" FOREIGN KEY ("workspaceId", "guardianLinkId") REFERENCES "GuardianLink"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionAnnouncement" ADD CONSTRAINT "InstitutionAnnouncement_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionAnnouncement" ADD CONSTRAINT "InstitutionAnnouncement_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstitutionAnnouncement" ADD CONSTRAINT "InstitutionAnnouncement_institutionId_classId_fkey" FOREIGN KEY ("institutionId", "classId") REFERENCES "ClassSection"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassResource" ADD CONSTRAINT "ClassResource_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassResource" ADD CONSTRAINT "ClassResource_workspaceId_institutionId_fkey" FOREIGN KEY ("workspaceId", "institutionId") REFERENCES "Institution"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassResource" ADD CONSTRAINT "ClassResource_institutionId_classId_fkey" FOREIGN KEY ("institutionId", "classId") REFERENCES "ClassSection"("institutionId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassResource" ADD CONSTRAINT "ClassResource_institutionId_subjectId_fkey" FOREIGN KEY ("institutionId", "subjectId") REFERENCES "Subject"("institutionId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "DemoWorkspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Rules Prisma can't express.

-- One active class teacher per class; one active assignment per teacher, class and subject.
CREATE UNIQUE INDEX "TeacherAssignment_one_class_teacher" ON "TeacherAssignment"("classId") WHERE "kind" = 'CLASS_TEACHER' AND "endedAt" IS NULL;
CREATE UNIQUE INDEX "TeacherAssignment_one_per_subject" ON "TeacherAssignment"("classId", "membershipId", "subjectId") WHERE "kind" = 'SUBJECT_TEACHER' AND "endedAt" IS NULL;
-- A student is in one class at a time, and roll numbers are unique inside a class.
CREATE UNIQUE INDEX "StudentEnrollment_one_active" ON "StudentEnrollment"("studentId") WHERE "endedAt" IS NULL;
CREATE UNIQUE INDEX "StudentEnrollment_roll" ON "StudentEnrollment"("classId", "rollNumber") WHERE "endedAt" IS NULL AND "rollNumber" <> '';
-- One open enrollment request per person and institution.
CREATE UNIQUE INDEX "EnrollmentClaim_one_open" ON "EnrollmentClaim"("institutionId", "userId") WHERE "status" IN ('PENDING', 'NEEDS_INFO');
-- One open or active link per guardian and student.
CREATE UNIQUE INDEX "GuardianLink_one_open" ON "GuardianLink"("studentId", "guardianId") WHERE "guardianId" IS NOT NULL AND "status" IN ('PENDING_REVIEW', 'ACTIVE');
CREATE UNIQUE INDEX "AcademicYear_one_current" ON "AcademicYear"("institutionId") WHERE "isCurrent";

ALTER TABLE "TeacherAssignment" ADD CONSTRAINT "TeacherAssignment_subject_check" CHECK (("kind" = 'SUBJECT_TEACHER') = ("subjectId" IS NOT NULL));
-- An approved enrollment always names the roster record and how the person was verified.
ALTER TABLE "EnrollmentClaim" ADD CONSTRAINT "EnrollmentClaim_approved_check" CHECK ("status" <> 'APPROVED' OR ("studentId" IS NOT NULL AND "method" IS NOT NULL AND "reviewedById" IS NOT NULL));
-- A guardian link can only be active with a known account, verified contact, validated relationship and consent.
ALTER TABLE "GuardianLink" ADD CONSTRAINT "GuardianLink_active_check" CHECK ("status" <> 'ACTIVE' OR ("guardianId" IS NOT NULL AND "contactVerifiedAt" IS NOT NULL AND "relationshipMethod" IS NOT NULL AND "guardianConsentAt" IS NOT NULL AND "reviewedById" IS NOT NULL));
-- A private file belongs to exactly one thing, which decides who may read it.
ALTER TABLE "PrivateFile" ADD CONSTRAINT "PrivateFile_one_owner_check" CHECK (num_nonnulls("applicationId", "guardianLinkId", "resourceId") = 1);

-- Audit, consent and verification history can be added to, never rewritten. (Rows still go when
-- a whole demo workspace is deleted.)
CREATE FUNCTION "reject_update"() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
CREATE TRIGGER "AuditEvent_append_only" BEFORE UPDATE ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION "reject_update"();
CREATE TRIGGER "ConsentEvent_append_only" BEFORE UPDATE ON "ConsentEvent" FOR EACH ROW EXECUTE FUNCTION "reject_update"();
CREATE TRIGGER "VerificationEvent_append_only" BEFORE UPDATE ON "VerificationEvent" FOR EACH ROW EXECUTE FUNCTION "reject_update"();

-- If this ever runs against a Supabase database, keep the new tables away from its public Data
-- API, like every other app table. On plain PostgreSQL only RLS is enabled, which the owning
-- role bypasses.
DO $$
DECLARE
  t text;
  api_roles boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
                   AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'PlatformGrant','Institution','InstitutionApplication','VerificationEvent','PrivateFile','InstitutionMembership',
    'InstitutionRoleGrant','AcademicYear','AcademicTerm','Department','AcademicProgram','Subject','ClassSection',
    'TeacherAssignment','StudentRecord','StudentEnrollment','EnrollmentClaim','GuardianLink','ConsentEvent',
    'InstitutionAnnouncement','ClassResource','AuditEvent'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF api_roles THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
END $$;
