/* ─── In-app Help / Guides content ───────────────────────────────────────────
   Role-aware, step-by-step guidance for the POSM field-execution platform. This module is
   PURE DATA (no React, no imports) so it stays trivially testable and reusable.

   The copy is grounded in the REAL flows of each portal — recce → ASM approval → install →
   auditor review, plus the admin masters/config. Keep it accurate: if a flow changes, update
   the matching topic here rather than inventing capabilities the app does not have.
──────────────────────────────────────────────────────────────────────────── */

/** The seven backend roles this platform ships. Mirrors the UserRole enum used by the guards. */
export type HelpRole =
  | 'VENDOR_FIELD'
  | 'ASM'
  | 'AUDITOR'
  | 'AUDITOR_ADMIN'
  | 'CLIENT_ADMIN'
  | 'GIFSY_ADMIN'
  | 'VENDOR_HO';

/** One "how do I…" topic: a title plus ordered, plain-language steps. */
export interface HelpTopic {
  /** Short, action-oriented heading, e.g. "Capture a recce". Always non-empty. */
  title: string;
  /** One short instruction per step. Always at least one entry. */
  steps: string[];
}

/** A reusable callout block (used for the shared field rules). */
export interface HelpNote {
  title: string;
  points: string[];
}

/** The complete guide for a single role. */
export interface RoleGuide {
  role: HelpRole;
  /** Human-friendly role name shown in the UI. */
  label: string;
  /** One or two sentences: what this portal is for. */
  intro: string;
  /** The home route for this role (handy "take me there" link on the guide). */
  home: string;
  /** Ordered list of topics. */
  topics: HelpTopic[];
  /** When true the shared geo-fence / photo rules are relevant to this role. */
  showFieldNotes: boolean;
}

/** Human role labels — the single source of truth for how each role is named in the UI. */
export const ROLE_LABELS: Record<HelpRole, string> = {
  CLIENT_ADMIN: 'Client Admin',
  ASM: 'ASM (Area Sales Manager)',
  AUDITOR: 'Auditor',
  AUDITOR_ADMIN: 'Auditor Admin',
  VENDOR_HO: 'Vendor — Head Office',
  VENDOR_FIELD: 'Vendor — Field',
  GIFSY_ADMIN: 'Platform Admin',
};

/**
 * Shared "good to know" rules for anyone who captures or reviews field photos. Reused across
 * the field-facing roles so the geo-fence / photo policy is stated once and identically.
 */
export const FIELD_NOTES: HelpNote = {
  title: 'Photo & location rules — good to know',
  points: [
    'You must be physically at the outlet, inside its geo-fence, for the capture to be accepted. If you are too far away the app will block the photo.',
    'Take one distinct, real photo per Element slot — do not reuse the same shot for two Elements or upload from your gallery.',
    'An installation photo must be a fresh, post-install picture. Re-using the recce photo at the install stage is not allowed.',
    'Keep good lighting and frame the whole Element. Clear photos get approved faster and avoid re-capture.',
  ],
};

/** The full guide content, keyed by role. */
export const HELP_CONTENT: Record<HelpRole, RoleGuide> = {
  VENDOR_FIELD: {
    role: 'VENDOR_FIELD',
    label: ROLE_LABELS.VENDOR_FIELD,
    home: '/field/sites',
    showFieldNotes: true,
    intro:
      'This is your field app for putting up Elements at your assigned outlets. You capture a recce at each outlet, and once your ASM approves it you go back to install and photograph the finished Element.',
    topics: [
      {
        title: 'Find and open one of my outlets',
        steps: [
          'Tap “Outlets” in the bottom menu — it lists every outlet assigned to you.',
          'Search by name, or tap the filter icon to filter by code, town or RS code.',
          'Tap an outlet to see its details and directions.',
          'Prefer to work by distance? Open “Nearby” to see the closest outlets to you right now.',
        ],
      },
      {
        title: 'Capture a recce',
        steps: [
          'Open the outlet and tap “Start recce”.',
          'Travel to the outlet — you must be inside its geo-fence for the app to let you capture.',
          'For each Element slot, take one clear, distinct photo of where the Element will go.',
          'Review your photos, then submit. The recce goes to your ASM for approval.',
          'You can track it on the “Installation” tab — it sits under “Awaiting ASM approval” until the ASM acts.',
        ],
      },
      {
        title: 'Fix a rejected recce',
        steps: [
          'An app recce Head Office sent back shows in “Recce to do” marked “Sent back”; a manual recce sent back shows on the “Installation” tab under “Needs re-capture”.',
          'Read the reason Head Office sent it back — it tells you what to fix.',
          'Tap it (or “Re-capture”), return to the outlet, and take fresh photos that address the reason.',
          'Submit again. This updates the same recce rather than creating a new one, and it goes straight back to Head Office.',
          'If the ASM rejected an app recce, it shows on the “Installation” tab under “App recce rejected by ASM (final)” with the reason. It can’t be re-captured in the app — tap “Log a manual recce” if the outlet still needs one.',
        ],
      },
      {
        title: 'Do the installation after approval',
        steps: [
          'On the “Installation” tab, find the outlet under “Ready to install” (fully approved, including Head Office).',
          'Tap the outlet to open its details (tap “Directions” if you need to get there), then tap “Start installation”. You can also start it from “Nearby” — on the Install or All tab, tap the outlet’s pin and then “Start installation”.',
          'If the outlet has more than one approved recce, you’ll be asked to pick which one to install.',
          'Put up each Element at the outlet, inside the geo-fence.',
          'Photograph every installed Element with a fresh post-install photo (not the recce photo).',
          'Submit. Your installation now goes to the Auditor for final review.',
        ],
      },
      {
        title: 'Complete a manual task',
        steps: [
          'Open “Tasks” to see any ad-hoc tasks your admin has assigned to you.',
          'Tap a task to see what is required and any form to fill in.',
          'Complete the steps, capture anything requested, and submit.',
        ],
      },
    ],
  },

  ASM: {
    role: 'ASM',
    label: ROLE_LABELS.ASM,
    home: '/review',
    showFieldNotes: true,
    intro:
      'You review the recces captured by field vendors in your territory. Approving a recce sends it on to Head Office; rejecting it is final — no further app recce at that outlet (manual recces are still possible).',
    topics: [
      {
        title: 'Work your pending recce approvals',
        steps: [
          'Open “Approval Pending” to see the recces waiting for your approval.',
          'You only see outlets in your own territory.',
          'Tap a recce to open it and review every Element photo.',
        ],
      },
      {
        title: 'Approve a recce',
        steps: [
          'Open the recce and check each Element photo against the outlet and the expected Element slots.',
          'Confirm the photos are clear, distinct, and taken at the outlet.',
          'Tap “Approve”. The recce goes to Head Office; once HO approves it, the vendor can install at that outlet.',
        ],
      },
      {
        title: 'Reject a recce',
        steps: [
          'If a photo is unclear, reused, or clearly not at the outlet, tap “Reject”.',
          'Pick the reason code that best explains the problem — the vendor sees this.',
          'Rejecting is final — no further app recce at this outlet (manual recces are still possible). The vendor sees the outlet as “App recce rejected by ASM (final)”.',
        ],
      },
    ],
  },

  AUDITOR: {
    role: 'AUDITOR',
    label: ROLE_LABELS.AUDITOR,
    home: '/audit',
    showFieldNotes: true,
    intro:
      'You give installations their final check. For each Element you compare the installed photo against the approved recce photo, then approve or reject. Installations waiting for audit are shared out equally between the active auditors, and you see only the ones assigned to you.',
    topics: [
      {
        title: 'Work the installation review queue',
        steps: [
          'Open “Review queue” to see the installations assigned to you, oldest first.',
          'New installations are shared out equally between the active auditors, taking turns. When an auditor joins or leaves, waiting work is re-shared, so your list can change.',
          'Tap one to open its per-Element comparison view.',
          'If you see “This installation was moved to another auditor — refresh your queue.”, it was re-shared while you had it open. You are taken back to your queue, which reloads without it.',
        ],
      },
      {
        title: 'Compare install vs recce, per Element',
        steps: [
          'For each Element, the install photo is shown next to its recce photo.',
          'Check that the Element was actually installed and matches the approved recce slot.',
          'Confirm the install photo is a fresh post-install shot, not a copy of the recce photo.',
          'A “Looks very similar to the recce photo” badge is an automatic similarity hint, not proof of reuse — compare the two photos yourself before deciding.',
        ],
      },
      {
        title: 'Approve or reject an installation',
        steps: [
          'If every Element checks out, tap “Approve” to close the installation.',
          'If something is wrong, tap “Reject” and give a reason.',
          'A rejection goes to Head Office, who either upholds it (final) or approves the installation anyway. There is no re-submit by the vendor.',
        ],
      },
      {
        title: 'Enter element rates',
        steps: [
          'Open “Rates”. A rate is per vendor, state and element — ₹ per sq ft for sized elements, ₹ per piece for unit elements.',
          'Use “Add rate” for one rate, or download the Excel template and upload many at once. Uploaded rows are saved as drafts.',
          'Submit drafts to Head Office. Once approved a rate is locked — ask Head Office to unlock it if it needs to change.',
        ],
      },
      {
        title: 'Going on leave',
        steps: [
          'Installations assigned to you wait for you while you are away — they are not moved automatically.',
          'If they should not wait, ask your Auditor Admin, who will ask Head Office to deactivate your login (only Head Office can). Your waiting installations are then shared out between the other auditors; the ones you already audited stay credited to you.',
        ],
      },
    ],
  },

  AUDITOR_ADMIN: {
    role: 'AUDITOR_ADMIN',
    label: ROLE_LABELS.AUDITOR_ADMIN,
    home: '/auditor-admin',
    showFieldNotes: false,
    intro:
      'You lead the auditing team. You watch every auditor’s workload and figures, enter element rates and run payment reports. You can look at every auditor’s queue but it is view only — you cannot approve, reject, change elements or move installations.',
    topics: [
      {
        title: 'How work is split between auditors',
        steps: [
          'Each installation waiting for audit is given to one auditor. Work is shared out equally by count between the active auditors, taking turns — a faster auditor does not get more.',
          'When an auditor is created, re-activated or changed to the Auditor role, all waiting work is re-shared so everyone holds the same amount.',
          'When an auditor is deactivated or changed away from the Auditor role, their waiting installations are shared out between the remaining auditors. Installations they already audited stay credited to them.',
          'If Head Office sends an installation back for a re-check after an element change, it goes back to the same auditor (or to the next one in turn if that auditor is no longer active).',
          'If there are no active auditors, installations wait with no auditor assigned and a red banner says how many. Ask Head Office to add or re-activate an auditor — the next auditor to join picks them up.',
        ],
      },
      {
        title: 'When an auditor is on leave',
        steps: [
          'Nothing changes automatically — their installations wait for them. There is no “away” setting.',
          'The only way to free their queue is to deactivate their login (Head Office does this in Admin → Users). Their waiting installations are then shared out between the other auditors.',
          'Re-activate the login when they are back; waiting work is then re-shared to include them.',
        ],
      },
      {
        title: 'Read the Team page',
        steps: [
          'Open “Team”. Pick a date range (the last 7, 30 or 90 days, or your own dates up to 366 days).',
          'Each row is one auditor: installations assigned, approved, rejected, element changes proposed, pending now, waiting on HO, average time to decide, oldest pending, and rejections Head Office overruled.',
          '“Assigned” counts installations given to them in the dates that they still hold — items moved to another auditor drop out, so approved + rejected can be more than Assigned.',
          '“Pending now”, “Waiting on HO” and “Oldest pending” are live and ignore the dates. “Waiting on HO” = an element change is with Head Office, so the auditor can’t act on it yet; it is not counted in “Pending now” or “Oldest pending”. Oldest pending runs from when the item was (last) given to the auditor.',
          'Deactivated auditors with work in the range are shown as “Inactive”.',
          'The bar chart shows how many installations each auditor decided per day (per week for ranges over 60 days). Each auditor’s bars are scaled to their own busiest day — open “Show the numbers” under the chart for the exact counts.',
        ],
      },
      {
        title: 'Look at the queues (view only)',
        steps: [
          'Open “Queues” to see every installation waiting for audit and who it is assigned to.',
          'Use “Assigned to” to see one auditor’s queue, or “Unassigned” for installations with no auditor.',
          'Open an installation to see its photos and checks. There are no approve or reject buttons for you — the assigned auditor (or Head Office) decides.',
        ],
      },
      {
        title: 'Enter element rates',
        steps: [
          'Open “Rates”. A rate is per vendor, state and element — ₹ per sq ft for sized elements, ₹ per piece for unit elements.',
          'Use “Add rate” for one rate, or download the Excel template and upload many at once. Uploaded rows are saved as drafts.',
          'Submit drafts to Head Office. Once approved a rate is locked — ask Head Office to unlock it if it needs to change.',
        ],
      },
      {
        title: 'Generate a payment report',
        steps: [
          'Only you can preview and generate payment reports.',
          'Open “Payments”, choose all vendors or some vendors, and click “Preview”. Nothing is saved yet.',
          'Check the totals and the “Held” list — elements with no approved rate, no state on the outlet, or no size are left out and picked up by a later report once fixed.',
          'Click “Generate payment report” and confirm. Everything in it is marked paid — this is final and cannot be undone.',
          'The Excel downloads straight away and stays in the history for re-download. Head Office can see the history and downloads too.',
        ],
      },
      {
        title: 'Download reports',
        steps: [
          'Open “Reports” for the Recce Report, the same one Head Office sees, including the cost columns.',
          'Filter it, then download it as Excel or export selected outlets to PowerPoint.',
        ],
      },
    ],
  },

  CLIENT_ADMIN: {
    role: 'CLIENT_ADMIN',
    label: ROLE_LABELS.CLIENT_ADMIN,
    home: '/admin/analytics',
    showFieldNotes: false,
    intro:
      'You run the program for your organisation: set up the masters (vendors, users, Element types, outlets), configure capture rules, assign ad-hoc tasks, and watch progress through analytics and reports. You can also open the review and audit consoles.',
    topics: [
      {
        title: 'Add outlets (single entry or bulk Excel upload)',
        steps: [
          'Open “Outlets”.',
          'Click “New outlet”: use “Single entry” to add one outlet, or the “Bulk upload” tab to add many from Excel.',
          'For a bulk upload, download the template, fill in each outlet with its location, and upload it.',
          'Each file can have up to 25,000 rows and be up to 8 MB. Large files run in the background — you can leave the page and come back.',
          'Check “Recent uploads” on the Outlets page for progress and the result (created / updated / skipped / errors), and download the report — fix any rejected rows and re-upload them.',
        ],
      },
      {
        title: 'Manage vendors and users',
        steps: [
          'Open “Vendors” to add or edit the vendor companies working your outlets.',
          'Open “Users” to create field vendors, ASMs, auditors, Auditor Admins and other logins, and set their role.',
          'Waiting installations are shared out equally between active auditors. Deactivating an auditor shares their waiting work out to the others; creating or re-activating one re-shares all waiting work.',
          'Assign field users to a vendor so their outlet list and work are scoped correctly.',
        ],
      },
      {
        title: 'Define Element types',
        steps: [
          'Open “Element Types”.',
          'Add each kind of Element your program uses.',
          'These are the Element slots vendors photograph during a recce and installation.',
        ],
      },
      {
        title: 'Set geo-fence and capture rules',
        steps: [
          'Open “Settings”.',
          'Set the geo-fence radius that decides how close a vendor must be to capture.',
          'Adjust the capture configuration for how photos are taken and validated.',
        ],
      },
      {
        title: 'Create ad-hoc manual tasks',
        steps: [
          'Open “Manual tasks”.',
          'Create a manual task and, if needed, build a form for the field user to fill in.',
          'Assign it to the vendors who should complete it — it appears in their “Tasks”.',
        ],
      },
      {
        title: 'Track progress and schedule reports',
        steps: [
          'Open “Analytics” for live dashboards on recce, install and audit progress.',
          'Open “Email reports” to set up scheduled email reports delivered to your inbox.',
        ],
      },
      {
        title: 'Watch the auditor team',
        steps: [
          'Open “Auditor team” for each auditor’s figures over a date range: assigned, approved, rejected, pending now, waiting on HO (element changes waiting for your decision — not counted as the auditor’s pending work), speed, and rejections you overruled.',
          'If installations are waiting with no auditor assigned, a red banner shows on Analytics and on the Auditor team page. Add or re-activate an auditor to clear it.',
          'In the audit queue you can filter by “Assigned to” (including “Unassigned”). You can still audit any installation yourself; it is credited to you.',
        ],
      },
      {
        title: 'Approve element rates and track payments',
        steps: [
          'Open “Element rates” to approve the rates the auditors or the Auditor Admin submitted, or send one back with a reason. Approved rates are locked.',
          'To change an approved rate, “Unlock” it with a reason — the approved amount stays in force until the new amount is approved.',
          'Open “Payments” for unpaid, paid and held costs per vendor and element, and to download past payment reports. The Auditor Admin generates payment reports.',
        ],
      },
    ],
  },

  GIFSY_ADMIN: {
    role: 'GIFSY_ADMIN',
    label: ROLE_LABELS.GIFSY_ADMIN,
    home: '/admin/analytics',
    showFieldNotes: false,
    intro:
      'As Platform Admin you have the same admin screens as a Client Admin — vendors, users, Element types, outlets, manual tasks, analytics, reports and settings — but your view spans every tenant on the platform rather than a single organisation.',
    topics: [
      {
        title: 'Work across tenants',
        steps: [
          'Every admin screen shows data across all client organisations, not just one.',
          'Use it to support clients, spot-check configuration, and monitor program health platform-wide.',
        ],
      },
      {
        title: 'Manage masters and configuration',
        steps: [
          'Outlets, vendors, users, Element types, settings, manual tasks, analytics and reports all work as they do for a Client Admin.',
          'Outlets can be added one at a time (“New outlet” → Single entry) or in bulk from Excel (“New outlet” → Bulk upload).',
        ],
      },
      {
        title: 'Review and audit',
        steps: [
          'You can open the recce review and installation audit consoles as well.',
          'Note: Platform Admin accounts are not created from the admin UI — they are provisioned by the platform team.',
        ],
      },
    ],
  },

  VENDOR_HO: {
    role: 'VENDOR_HO',
    label: ROLE_LABELS.VENDOR_HO,
    home: '/vendor',
    showFieldNotes: false,
    intro:
      'This is your read-only head-office console. It shows analytics over your own vendor fleet’s progress — recces, installations and audit outcomes — so you can see how your field teams are doing at a glance.',
    topics: [
      {
        title: 'Read your fleet dashboard',
        steps: [
          'Open your console home to see the analytics widgets for your vendor fleet.',
          'Track how many recces, installations and audits your field users have completed.',
          'Everything here is view-only — you monitor progress rather than capture or approve work.',
        ],
      },
      {
        title: 'Understand the numbers',
        steps: [
          'Recce counts reflect what your field users have submitted for ASM approval.',
          'Installation and audit figures show how much work has been approved and finalised.',
          'If figures look wrong, check with your field users or your program’s Client Admin.',
        ],
      },
    ],
  },
};

/** Ordered role list — controls the order roles appear in the admin role switcher. */
export const HELP_ROLES: HelpRole[] = [
  'VENDOR_FIELD',
  'ASM',
  'AUDITOR',
  'AUDITOR_ADMIN',
  'CLIENT_ADMIN',
  'GIFSY_ADMIN',
  'VENDOR_HO',
];

/** Type guard: is this string one of the known roles? */
export function isHelpRole(role: string | null | undefined): role is HelpRole {
  return role != null && Object.prototype.hasOwnProperty.call(HELP_CONTENT, role);
}

/**
 * Resolve a backend role string to its guide. Returns null when the role is unknown/absent
 * so the caller can render a loading or fallback state.
 */
export function getGuide(role: string | null | undefined): RoleGuide | null {
  return isHelpRole(role) ? HELP_CONTENT[role] : null;
}
