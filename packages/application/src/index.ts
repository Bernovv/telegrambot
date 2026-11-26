import type { HealthSnapshot } from "@ticket-platform/contracts";

export function getLivenessSnapshot(service: string, version: string): HealthSnapshot {
  return {
    service,
    status: "healthy",
    version,
    checkedAt: new Date().toISOString()
  };
}

export * from "./identity.js";
export * from "./phone.js";
export * from "./channel-lookup.js";
export * from "./outbox.js";
export * from "./health.js";
export * from "./admin-authorization.js";
export * from "./admin-operations.js";
export * from "./admin-events.js";
export * from "./admin-event-management.js";
export * from "./admin-event-catalog-management.js";
export * from "./admin-event-content-management.js";
export * from "./admin-event-offer-management.js";
export * from "./admin-event-scenario-management.js";
export * from "./scenario-runtime.js";
export * from "./admin-bootstrap.js";
export * from "./admin-role-grant.js";
export * from "./orders.js";
export * from "./order-references.js";
export * from "./offer-acceptance.js";
export * from "./order-expiry.js";
export * from "./admin-order-cancellation.js";
export * from "./payment-confirmation.js";
export * from "./ticket-references.js";
export * from "./notification-delivery.js";
export * from "./ticket-access.js";
export * from "./telegram-purchase-flow.js";
export * from "./tbank-payments.js";
export * from "./tbank-reconciliation.js";
export * from "./tbank-refunds.js";
export * from "./referral-balance.js";
export * from "./event-reminders.js";
export * from "./participants-export.js";
export * from "./admin-broadcast.js";
export * from "./admin-broadcast-image.js";
export * from "./admin-outreach.js";
export * from "./admin-accommodation.js";
export * from "./admin-event-participants.js";
export * from "./admin-event-expenses.js";
export * from "./admin-event-inventory.js";
export * from "./admin-event-team.js";
export * from "./admin-staff.js";
export * from "./admin-event-overview.js";
export * from "./admin-event-report.js";
export * from "./telegram-access.js";
export * from "./site-registration.js";
export * from "./registration-greeting.js";
export * from "./admin-event-greeting.js";
export * from "./event-campaign-sync.js";
export * from "./call-window.js";
export * from "./course.js";
export * from "./auto-tasks.js";
export * from "./admin-conversations.js";
export * from "./conversation-attachments.js";
export * from "./conversation-replies.js";
export * from "./conversations.js";
export * from "./zvonobot.js";
export * from "./account-broadcast.js";
