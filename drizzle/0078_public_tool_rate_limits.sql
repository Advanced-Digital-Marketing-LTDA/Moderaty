CREATE TABLE `public_tool_rate_limits` (
	`scope` text NOT NULL,
	`visitor_hash` text NOT NULL,
	`window_start` text NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`scope`, `visitor_hash`)
);
--> statement-breakpoint
CREATE INDEX `public_tool_rate_limits_window_idx` ON `public_tool_rate_limits` (`window_start`);