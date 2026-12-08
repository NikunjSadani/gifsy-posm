import { Global, Module } from '@nestjs/common';
import { AuditAssignmentService } from './audit-assignment.service';
import { AuditAssignmentSweep } from './audit-assignment.sweep';

/**
 * Multi-auditor split engine (docs/plans/MULTI-AUDITOR-PLAN.md §4). @Global so the installation,
 * users and HO-review services can inject it without each module importing this one. Stateless: every
 * method runs inside the caller's Prisma transaction. AuditAssignmentSweep places stranded unassigned
 * work once at boot (never crashes boot).
 */
@Global()
@Module({
  providers: [AuditAssignmentService, AuditAssignmentSweep],
  exports: [AuditAssignmentService],
})
export class AuditAssignmentModule {}
