CREATE TABLE `connector_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`member_id` text NOT NULL,
	`kind` text NOT NULL,
	`display_name` text NOT NULL,
	`scope_config_json` text DEFAULT '{}' NOT NULL,
	`visibility_mode` text DEFAULT 'private' NOT NULL,
	`encrypted_credentials` text,
	`sync_cursor` text,
	`status` text DEFAULT 'active' NOT NULL,
	`last_error` text,
	`last_synced_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "connector_accounts_kind" CHECK(`kind` IN ('apple_calendar', 'google_calendar', 'email_imap', 'email_oauth', 'notion', 'feishu', 'mcp_custom')),
	CONSTRAINT "connector_accounts_visibility_mode" CHECK(`visibility_mode` IN ('private', 'shared_redacted', 'shared_facts')),
	CONSTRAINT "connector_accounts_status" CHECK(`status` IN ('active', 'paused', 'error', 'disconnected'))
);
--> statement-breakpoint
CREATE INDEX `connector_accounts_member` ON `connector_accounts` (`household_id`,`member_id`,`kind`);
--> statement-breakpoint
CREATE TABLE `connector_raw_items` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`account_id` text NOT NULL,
	`member_id` text NOT NULL,
	`external_id` text NOT NULL,
	`item_kind` text NOT NULL,
	`title` text NOT NULL,
	`body_text` text DEFAULT '' NOT NULL,
	`start_at` integer,
	`end_at` integer,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`content_hash` text NOT NULL,
	`deleted` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `connector_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "connector_raw_items_kind" CHECK(`item_kind` IN ('calendar_event', 'email_travel', 'email_bill', 'email_appointment', 'email_delivery', 'note'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connector_raw_items_account_external` ON `connector_raw_items` (`account_id`,`external_id`);
--> statement-breakpoint
CREATE INDEX `connector_raw_items_member_time` ON `connector_raw_items` (`member_id`,`deleted`,`start_at`);
--> statement-breakpoint
CREATE TABLE `connector_signals` (
	`id` text PRIMARY KEY NOT NULL,
	`origin_host_id` text NOT NULL,
	`hlc` text NOT NULL,
	`rev` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`household_id` text NOT NULL,
	`member_id` text NOT NULL,
	`source_account_id` text NOT NULL,
	`source_raw_key` text NOT NULL,
	`signal_kind` text NOT NULL,
	`starts_at` integer,
	`ends_at` integer,
	`redacted_label` text NOT NULL,
	`visibility` text DEFAULT 'private' NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "connector_signals_kind" CHECK(`signal_kind` IN ('busy_window', 'travel', 'deadline', 'bill')),
	CONSTRAINT "connector_signals_visibility" CHECK(`visibility` IN ('private', 'shared'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connector_signals_source_key` ON `connector_signals` (`member_id`,`source_account_id`,`source_raw_key`);
--> statement-breakpoint
CREATE INDEX `connector_signals_household_time` ON `connector_signals` (`household_id`,`visibility`,`deleted_at`,`starts_at`);
--> statement-breakpoint
CREATE TABLE `connector_conflicts` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`member_id` text NOT NULL,
	`signal_id` text NOT NULL,
	`conflict_key` text NOT NULL,
	`conflict_summary` text NOT NULL,
	`target_conversation_id` text NOT NULL,
	`target_ticket_id` text,
	`status` text DEFAULT 'detected' NOT NULL,
	`published_message_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "connector_conflicts_status" CHECK(`status` IN ('detected', 'notified', 'resolved', 'dismissed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connector_conflicts_household_key` ON `connector_conflicts` (`household_id`,`conflict_key`);
--> statement-breakpoint
CREATE INDEX `connector_conflicts_member_status` ON `connector_conflicts` (`member_id`,`status`,`updated_at`);
--> statement-breakpoint
CREATE TABLE `connector_write_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`member_id` text NOT NULL,
	`account_id` text NOT NULL,
	`action_kind` text NOT NULL,
	`title` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`external_event_id` text,
	`conflict_id` text,
	`status` text DEFAULT 'awaiting_confirmation' NOT NULL,
	`applied_external_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `connector_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "connector_write_proposals_action" CHECK(`action_kind` IN ('calendar_upsert', 'calendar_reschedule')),
	CONSTRAINT "connector_write_proposals_status" CHECK(`status` IN ('awaiting_confirmation', 'confirmed', 'applied', 'dismissed'))
);
--> statement-breakpoint
CREATE INDEX `connector_write_proposals_member_status` ON `connector_write_proposals` (`member_id`,`status`,`created_at`);
