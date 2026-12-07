CREATE TABLE `public_tool_video_uses` (
	`scope` text NOT NULL,
	`subject_hash` text NOT NULL,
	`day` text NOT NULL,
	`video_id` text NOT NULL,
	PRIMARY KEY(`scope`, `subject_hash`, `day`, `video_id`)
);
--> statement-breakpoint
CREATE INDEX `public_tool_video_uses_day_idx` ON `public_tool_video_uses` (`day`);