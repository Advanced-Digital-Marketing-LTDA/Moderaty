CREATE TABLE `signup_alerts` (
	`user_id` text PRIMARY KEY NOT NULL,
	`due_at` text,
	`claim` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`sent_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `signup_alerts_due_idx` ON `signup_alerts` (`due_at`);