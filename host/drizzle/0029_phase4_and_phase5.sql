CREATE TABLE `mcp_tool_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`member_id` text NOT NULL,
	`account_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`arguments_json` text DEFAULT '{}' NOT NULL,
	`summary` text NOT NULL,
	`status` text DEFAULT 'awaiting_confirmation' NOT NULL,
	`result_json` text,
	`error_text` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `connector_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "mcp_tool_proposals_status" CHECK(`status` IN ('awaiting_confirmation', 'confirmed', 'applied', 'failed', 'dismissed'))
);
--> statement-breakpoint
CREATE INDEX `mcp_tool_proposals_member_status` ON `mcp_tool_proposals` (`member_id`,`status`,`created_at`);
--> statement-breakpoint
CREATE TABLE `household_entitlements` (
	`household_id` text PRIMARY KEY NOT NULL,
	`tier` text DEFAULT 'local_free' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`monthly_token_limit` integer,
	`monthly_tokens_used` integer DEFAULT 0 NOT NULL,
	`daily_token_limit` integer,
	`billing_period_start` integer NOT NULL,
	`billing_period_end` integer NOT NULL,
	`cloud_endpoint` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "household_entitlements_tier" CHECK(`tier` IN ('local_free', 'cloud_byok', 'cloud_managed')),
	CONSTRAINT "household_entitlements_status" CHECK(`status` IN ('active', 'grace_period', 'quota_exhausted', 'suspended')),
	CONSTRAINT "household_entitlements_usage" CHECK(`monthly_tokens_used` >= 0)
);
--> statement-breakpoint
CREATE TABLE `member_byok_secrets` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`member_id` text NOT NULL,
	`provider` text NOT NULL,
	`label` text NOT NULL,
	`key_version` integer DEFAULT 1 NOT NULL,
	`iv_hex` text NOT NULL,
	`auth_tag_hex` text NOT NULL,
	`ciphertext_hex` text NOT NULL,
	`masked_hint` text NOT NULL,
	`base_url` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "member_byok_secrets_provider" CHECK(`provider` IN ('deepseek', 'openai-compatible'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `member_byok_secrets_member_provider` ON `member_byok_secrets` (`member_id`,`provider`);
--> statement-breakpoint
CREATE INDEX `member_byok_secrets_household` ON `member_byok_secrets` (`household_id`,`member_id`);
