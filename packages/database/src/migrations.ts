export interface MigrationDescriptor {
  readonly id: string;
  readonly description: string;
  readonly destructive: boolean;
}

export const migrations: readonly MigrationDescriptor[] = [
  {
    id: "20260721160000_foundation_identity_audit_outbox",
    description: "Create foundation identity, audit, outbox, and worker heartbeat tables",
    destructive: false
  },
  {
    id: "20260721162000_foundation_idempotency_keys",
    description: "Create foundation idempotency key table for Telegram updates, callbacks, webhooks, and jobs",
    destructive: false
  },
  {
    id: "20260722100000_contacts_wallet_ledger",
    description: "Create user contacts and the append-only wallet ledger foundation",
    destructive: false
  },
  {
    id: "20260722230000_pgboss_v37_outbox_queues",
    description: "Install pinned pg-boss v37 schema and provision outbox dispatch queues",
    destructive: false
  },
  {
    id: "20260723223000_admin_rbac",
    description: "Create admin accounts, roles, permission grants, and append-only audit protection",
    destructive: false
  },
  {
    id: "20260724120000_event_sales_catalog_orders",
    description: "Create event catalog, pricing, immutable offers and orders, reservations, and tickets",
    destructive: false
  },
  {
    id: "20260724170000_payment_confirmation_tickets",
    description: "Create payment attempts and append-only manual payment evidence",
    destructive: false
  },
  {
    id: "20260724190000_notification_delivery_ledger",
    description: "Create the leased idempotent notification delivery ledger",
    destructive: false
  },
  {
    id: "20260724220000_tbank_payment_attempts_webhooks",
    description: "Expand payment attempts and add append-only T-Bank webhook evidence",
    destructive: false
  },
  {
    id: "20260725120000_tbank_payment_reconciliation",
    description: "Add leased T-Bank reconciliation state and append-only observations",
    destructive: false
  },
  {
    id: "20260725160000_tbank_full_refunds",
    description: "Add full T-Bank refund requests, leases, and append-only evidence",
    destructive: false
  },
  {
    id: "20260726090000_business_picnic_2026_catalog_seed",
    description: "Seed the Business Picnic 2026 event, ticket products, pricing rules, and offer version",
    destructive: false
  },
  {
    id: "20260726120000_scenario_versions",
    description: "Create immutable versioned event scenarios, nodes, and edges",
    destructive: false
  },
  {
    id: "20260726160000_scenario_runtime",
    description: "Create pinned scenario sessions and append-only execution events",
    destructive: false
  },
  {
    id: "20260726200000_application_migration_checksums",
    description: "Create append-only SHA-256 evidence for applied application migrations",
    destructive: false
  },
  {
    id: "20260727090000_referral_program",
    description: "Create referral tier configuration and attribution, seeded with the 7/10/15% default tiers",
    destructive: false
  },
  {
    id: "20260728090000_participant_engagement",
    description: "Create participant questionnaire responses, reminder-cadence dedup, and admin broadcasts",
    destructive: false
  },
  {
    id: "20260728120000_outbox_dispatch_retry_window",
    description: "Widen the outbox dispatch retry window so a multi-hour Telegram outage cannot drop deliveries",
    destructive: false
  },
  {
    id: "20260728140000_phone_bonus_campaign",
    description: "Activate the 100 RUB phone bonus campaign outside development seeds",
    destructive: false
  },
  {
    id: "20260728160000_offer_version_pdf",
    description: "Publish the signed offer PDF as the active immutable offer version",
    destructive: false
  },
  {
    id: "20260729100000_outreach_tracking",
    description: "Create outreach campaigns, pre-registration contacts, assignments, and append-only manager activities",
    destructive: false
  },
  {
    id: "20260729110000_outreach_pipeline_tasks",
    description: "Add the outreach sales pipeline, stage history, and manager follow-up tasks",
    destructive: false
  },
  {
    id: "20260730100000_outreach_pipeline_columns",
    description: "Add per-campaign labels and ordering for outreach pipeline columns",
    destructive: false
  },
  {
    id: "20260730150000_outreach_flexible_pipeline_fields",
    description: "Let managers add/remove/rename outreach pipeline stages with a won/lost outcome flag, and add custom contact fields",
    destructive: false
  },
  {
    id: "20260731100000_event_accommodation",
    description: "Add tent accommodation planning: sleeping-place flag on products, manual party groups, and append-only fixed plans",
    destructive: false
  },
  {
    id: "20260731140000_event_participants_and_exclusions",
    description: "Add manually entered event participants, order exclusion for test orders, and archiving for outreach contacts",
    destructive: false
  },
  {
    id: "20260731170000_event_participant_details",
    description: "Add payment date and method to event participants plus their own custom field definitions and values",
    destructive: false
  },
  {
    id: "20260731200000_outreach_campaign_event",
    description: "Link an outreach campaign to the event it sells tickets for",
    destructive: false
  },
  {
    id: "20260801090000_outreach_campaign_archive",
    description: "Let a campaign be archived out of the list without losing its activity history",
    destructive: false
  },
  {
    id: "20260801140000_order_cancellation_and_contact_removal",
    description: "Add the orders.cancel permission and soft removal of a contact from a campaign",
    destructive: false
  },
  {
    id: "20260804100000_broadcast_test_run",
    description: "Mark a broadcast as a test run delivered only to the administrator chats",
    destructive: false
  },
  {
    id: "20260804140000_broadcast_audience_button_image",
    description: "Add audience selection, a link button and an image to broadcast campaigns",
    destructive: false
  },
  {
    id: "20260808120000_event_order_field_values",
    description: "Store paper questionnaire answers for bot buyers, keyed by their order",
    destructive: false
  },
  {
    id: "20260808140000_event_expenses",
    description: "Add vendors, expense categories and event expenses with estimate and actuals",
    destructive: false
  },
  {
    id: "20260808160000_inventory_and_private_tents",
    description: "Add the company stock with kits, per-event needs and the sleep-alone mark",
    destructive: false
  },
  {
    id: "20260808180000_event_organizers",
    description: "Add the organizer roster and their profit shares, visible to the owner only",
    destructive: false
  },
  {
    id: "20260813120000_outreach_contact_email",
    description: "Add email to outreach contacts as a fourth identity for import matching",
    destructive: false
  },
  {
    id: "20260813180000_outreach_contact_management",
    description: "Grant the delete permission and index the active contact base for editing, archiving and deleting",
    destructive: false
  },
  {
    id: "20260813210000_link_participants_to_contacts",
    description: "Backfill the participant link to the contact base by phone and create the missing contacts",
    destructive: false
  },
  {
    id: "20260814120000_outreach_contact_merge",
    description: "Point a duplicate contact at the master it was merged into, keeping its append-only history",
    destructive: false
  },
  {
    id: "20260814150000_link_participants_by_handle",
    description: "Link the remaining participants to the contact base by the Telegram handle kept in their note",
    destructive: false
  },
  {
    id: "20260814180000_outreach_import_journal",
    description: "Keep import runs and the rows that did not land so they survive a closed tab",
    destructive: false
  },
  {
    id: "20260814200000_participant_email_and_timepad",
    description: "Give a participant their email and let Timepad be the source of the list",
    destructive: false
  },
  {
    id: "20260814210000_event_attendance",
    description: "Record who actually reached the hall, per participant row rather than per ticket",
    destructive: false
  },
  {
    id: "20260820120000_site_registration",
    description: "Keep the registrations coming from the site form and let the bot tell the organizers about them",
    destructive: false
  },
  {
    id: "20260820160000_city_event_format_and_auto_campaign",
    description: "Tell a three-hour city meetup from an overnight trip, let an event be free, and give every event its own outreach campaign",
    destructive: false
  },
  {
    id: "20260821090000_outreach_person_tasks_and_notes",
    description: "Let a task belong to a person rather than to a campaign membership, and give managers accumulating notes with an author and a date",
    destructive: false
  },
  {
    id: "20260821140000_outreach_own_contacts",
    description: "Mark people who must not be cold-called so the badge follows them everywhere they show up",
    destructive: false
  },
  {
    id: "20260821160000_outreach_person_fields",
    description: "Store shared person fields, ownership, and personal meeting dates independently of campaign membership",
    destructive: false
  },
  {
    id: "20260821180000_outreach_standing_campaign",
    description: "Create the standing Business Wednesday outreach campaign shared across recurring events",
    destructive: false
  },
  {
    id: "20260821200000_outreach_task_rules",
    description: "Create configurable automatic follow-up task rules with idempotent trigger evidence",
    destructive: false
  },
  {
    id: "20260822090000_team_roles_and_mentor_slots",
    description: "Add head, manager, and mentor roles with mentor meeting slots",
    destructive: false
  },
  {
    id: "20260822100000_outreach_stage_task_rules",
    description: "Let the panel add task rules per trigger, including entering a pipeline stage",
    destructive: false
  },
  {
    id: "20260822160000_zvonobot_calls",
    description: "Store Zvonobot call webhooks verbatim and turn answered calls into funnel leads",
    destructive: false
  },
  {
    id: "20260822180000_max_channel_constraints",
    description: "Allow the MAX channel in scenario sessions, offer acceptances, contacts, and deliveries",
    destructive: false
  },
  {
    id: "20260822200000_order_channel",
    description: "Record which messenger an order was placed in so tickets are delivered there",
    destructive: false
  },
  {
    id: "20260823090000_conversations",
    description: "Store customer conversations and messages across messengers, append-only",
    destructive: false
  },
  {
    id: "20260823120000_activity_without_campaign",
    description: "Let a touchpoint exist outside a campaign and without a manager as its author",
    destructive: false
  },
  {
    id: "20260823150000_attachment_download_attempts",
    description: "Track attachment download attempts so one network blip is not a permanent failure",
    destructive: false
  },
  {
    id: "20260823180000_conversation_reply_queue",
    description: "Queue manager replies as messages instead of sending them straight from the panel",
    destructive: false
  },
  {
    id: "20260823210000_conversation_reply_tasks",
    description: "Open a task for the responsible manager whenever a customer writes",
    destructive: false
  },
  {
    id: "20260823230000_whatsapp_conversation_channel",
    description: "Allow WhatsApp as a conversation channel; ticket sales stay on the two bots",
    destructive: false
  },
  {
    id: "20260824090000_telegram_phone_lookups",
    description: "Ask Telegram whether a phone number has an account, one manager click at a time",
    destructive: false
  },
  {
    id: "20260825090000_conversation_reads",
    description: "Track how far each manager has read a conversation so the inbox can show unread counts",
    destructive: false
  },
  {
    id: "20260826090000_contact_channel_lookups",
    description: "Ask Telegram, MAX and WhatsApp whether a contact is reachable, one queue for all three",
    destructive: false
  },
  {
    id: "20260827090000_participant_from_funnel",
    description: "Allow the funnel as a participant source so a won card can enrol the person itself",
    destructive: false
  },
  {
    id: "20260828090000_contact_attribution",
    description: "Record the first-touch campaign a contact arrived with, and keep the raw marks on the request",
    destructive: false
  },
  {
    id: "20260829090000_stop_reply_tasks",
    description: "Stop opening a task for every incoming message now that the inbox shows unread threads",
    destructive: false
  },
  {
    id: "20260830090000_registration_greetings",
    description: "Greet each site registration from the company account in the first messenger that knows the phone",
    destructive: false
  },
  {
    id: "20260831090000_event_greetings_opt_in",
    description: "Make the registration greeting opt-in per event: nothing is sent until someone turns it on",
    destructive: false
  },
  {
    id: "20260901090000_account_broadcasts",
    description: "Broadcast from the company Telegram account: copy messages and video notes from Saved Messages to event participants",
    destructive: false
  },
  {
    id: "20261126090000_course_bot",
    description: "Online course in a separate Telegram bot: course events, lessons from a content channel, enrollments, delivery log and curator replies",
    destructive: false
  },
  {
    id: "20261201090000_razbor_follow_up",
    description: "Keep the 'free business review' opt-in from the site form and send a second message about it after the greeting",
    destructive: false
  }
];
