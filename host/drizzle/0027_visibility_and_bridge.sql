ALTER TABLE `messages` ADD COLUMN `visibility` text NOT NULL DEFAULT 'shared' CHECK (`visibility` IN ('private', 'shared'));
--> statement-breakpoint
ALTER TABLE `memories` ADD COLUMN `visibility` text NOT NULL DEFAULT 'shared' CHECK (`visibility` IN ('private', 'shared'));
--> statement-breakpoint
ALTER TABLE `memories` ADD COLUMN `sharing_tier` text NOT NULL DEFAULT 'shared_fact' CHECK (`sharing_tier` IN ('raw', 'redacted', 'shared_fact'));
--> statement-breakpoint
ALTER TABLE `diary_entries` ADD COLUMN `visibility` text NOT NULL DEFAULT 'shared' CHECK (`visibility` IN ('private', 'shared'));
--> statement-breakpoint
CREATE TABLE `member_visibility_preferences` (
	`member_id` text PRIMARY KEY NOT NULL,
	`default_direct_visibility` text DEFAULT 'private' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT `member_visibility_preferences_mode` CHECK(`default_direct_visibility` IN ('private', 'shared')),
	CONSTRAINT `member_visibility_preferences_revision` CHECK(`revision` > 0)
);
--> statement-breakpoint
CREATE TABLE `visibility_revocations` (
	`id` text PRIMARY KEY NOT NULL,
	`origin_host_id` text NOT NULL,
	`hlc` text NOT NULL,
	`rev` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	`household_id` text NOT NULL,
	`source_member_id` text NOT NULL,
	`resource_kind` text NOT NULL,
	`resource_id` text NOT NULL,
	`revoked_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT `visibility_revocations_kind` CHECK(`resource_kind` IN ('message', 'memory', 'diary'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `visibility_revocations_resource` ON `visibility_revocations` (`resource_kind`,`resource_id`);
--> statement-breakpoint
CREATE INDEX `visibility_revocations_household` ON `visibility_revocations` (`household_id`,`source_member_id`);
--> statement-breakpoint
CREATE TABLE `bridge_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`source_member_id` text NOT NULL,
	`source_message_id` text NOT NULL,
	`source_revision` integer NOT NULL,
	`target_member_id` text NOT NULL,
	`target_host_id` text NOT NULL,
	`route` text NOT NULL,
	`category` text NOT NULL,
	`confirmation_mode` text DEFAULT 'none' NOT NULL,
	`state` text NOT NULL,
	`draft_summary` text NOT NULL,
	`reason` text NOT NULL,
	`target_ticket_id` text,
	`published_message_id` text,
	`source_day` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer,
	`resolved_at` integer,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT `bridge_proposals_route` CHECK(`route` IN ('group', 'partner_direct', 'silent')),
	CONSTRAINT `bridge_proposals_category` CHECK(`category` IN ('shared_plan', 'schedule_conflict', 'emotional_care', 'interest_spark', 'status_heads_up')),
	CONSTRAINT `bridge_proposals_confirmation` CHECK(`confirmation_mode` IN ('none', 'light_ask')),
	CONSTRAINT `bridge_proposals_state` CHECK(`state` IN ('pending', 'awaiting_confirmation', 'dispatched', 'dropped', 'expired'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bridge_proposals_source` ON `bridge_proposals` (`source_message_id`,`source_revision`);
--> statement-breakpoint
CREATE INDEX `bridge_proposals_state` ON `bridge_proposals` (`household_id`,`source_member_id`,`state`);
--> statement-breakpoint
CREATE INDEX `bridge_proposals_quota` ON `bridge_proposals` (`source_member_id`,`source_day`,`route`,`state`);
--> statement-breakpoint
CREATE INDEX `bridge_proposals_cooldown` ON `bridge_proposals` (`source_member_id`,`confirmation_mode`,`created_at`);
--> statement-breakpoint
CREATE TABLE `bridge_direct_deliveries` (
	`proposal_id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`source_member_id` text NOT NULL,
	`source_message_id` text NOT NULL,
	`source_revision` integer NOT NULL,
	`target_member_id` text NOT NULL,
	`target_host_id` text NOT NULL,
	`text` text NOT NULL,
	`state` text NOT NULL,
	`reason` text,
	`message_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT `bridge_direct_deliveries_state` CHECK(`state` IN ('pending', 'published', 'dropped'))
);
--> statement-breakpoint
CREATE INDEX `bridge_direct_deliveries_due` ON `bridge_direct_deliveries` (`target_host_id`,`state`);
