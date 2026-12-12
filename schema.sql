-- Wayforward Study Centre database schema
-- Source workbook: Wayforward Study Centre Management - Backup 2026-08-26_16-00-14.xlsx
-- One table is created for each populated worksheet. The empty Sheet1 tab is ignored.
-- MySQL 8.0+ / MariaDB compatible. Import with utf8mb4 enabled.
-- Import spreadsheet rows after converting Excel serial dates to SQL DATE/DATETIME values.
-- Keep phone numbers, Aadhaar numbers, reference numbers and business IDs as text.
-- Foreign keys are intentionally not enforced at initial import; some source identifiers contain leading spaces or blanks.
-- After cleanup, add FK constraints from branch_id/member_id/application_id as required by the app.

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- Excel worksheet: Payment Receipts (16 columns)
CREATE TABLE IF NOT EXISTS `payment_receipts` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `receipt_upload_id` VARCHAR(160) NULL,
  `submitted_date` DATETIME NULL,
  `payment_date` DATE NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `member_id` VARCHAR(160) NULL,
  `student_name` VARCHAR(200) NULL,
  `fee_month` CHAR(7) NULL,
  `receipt_image_url` VARCHAR(2048) NULL,
  `receipt_image_file_id` VARCHAR(255) NULL,
  `status` VARCHAR(160) NULL,
  `reviewed_date` DATETIME NULL,
  `payment_receipt_number` VARCHAR(160) NULL,
  `admin_remarks` TEXT NULL,
  `bill_reference_number` VARCHAR(160) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_payment_receipts_receipt_upload_id` (`receipt_upload_id`),
  KEY `idx_payment_receipts_branch_member_date` (`branch_id`, `member_id`, `payment_date`),
  KEY `idx_payment_receipts_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Daily Walk-ins (15 columns)
CREATE TABLE IF NOT EXISTS `daily_walk_ins` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `daily_application_id` VARCHAR(160) NULL,
  `submitted_date` DATETIME NULL,
  `visit_date` DATE NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `student_name` VARCHAR(200) NULL,
  `mobile_number` VARCHAR(50) NULL,
  `aadhaar_number` VARCHAR(20) NULL,
  `aadhaar_document_url` VARCHAR(2048) NULL,
  `aadhaar_document_file_id` VARCHAR(255) NULL,
  `daily_fee` DECIMAL(12,2) NULL,
  `status` VARCHAR(160) NULL,
  `reviewed_date` DATETIME NULL,
  `admin_remarks` TEXT NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_daily_walk_ins_daily_application_id` (`daily_application_id`),
  KEY `idx_daily_walk_ins_branch_status` (`branch_id`, `status`),
  KEY `idx_daily_walk_ins_mobile` (`mobile_number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Fee Reminders (20 columns)
CREATE TABLE IF NOT EXISTS `fee_reminders` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `reminder_id` VARCHAR(160) NULL,
  `reminder_date` DATETIME NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `member_id` VARCHAR(160) NULL,
  `student_name` VARCHAR(200) NULL,
  `mobile_number` VARCHAR(50) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `expiry_date` DATE NULL,
  `days_remaining` SMALLINT UNSIGNED NULL,
  `amount_due` DECIMAL(12,2) NULL,
  `reminder_type` VARCHAR(160) NULL,
  `message` TEXT NULL,
  `delivery_channel` VARCHAR(160) NULL,
  `delivery_status` VARCHAR(160) NULL,
  `sent_date` DATETIME NULL,
  `response` TEXT NULL,
  `remarks` TEXT NULL,
  `created_date` DATETIME NULL,
  `last_updated` DATETIME NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_fee_reminders_reminder_id` (`reminder_id`),
  KEY `idx_fee_reminders_member_status` (`member_id`, `delivery_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Backup History (10 columns)
CREATE TABLE IF NOT EXISTS `backup_history` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `backup_id` VARCHAR(160) NULL,
  `backup_date` DATETIME NULL,
  `backup_name` VARCHAR(200) NULL,
  `backup_spreadsheet_id` VARCHAR(255) NULL,
  `backup_url` VARCHAR(2048) NULL,
  `backup_type` VARCHAR(160) NULL,
  `status` VARCHAR(160) NULL,
  `sheet_count` SMALLINT UNSIGNED NULL,
  `created_by` VARCHAR(160) NULL,
  `remarks` TEXT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_backup_history_backup_id` (`backup_id`),
  KEY `idx_backup_history_date` (`backup_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Renewal Intents (17 columns)
CREATE TABLE IF NOT EXISTS `renewal_intents` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `request_id` VARCHAR(160) NULL,
  `renewal_month` DATE NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `member_id` VARCHAR(160) NULL,
  `student_name` VARCHAR(200) NULL,
  `mobile_number` VARCHAR(50) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `current_expiry` DATE NULL,
  `monthly_fee` DECIMAL(12,2) NULL,
  `interest_status` VARCHAR(160) NULL,
  `response_date` DATETIME NULL,
  `response_source` VARCHAR(160) NULL,
  `remarks` TEXT NULL,
  `whatsapp_message_id` VARCHAR(255) NULL,
  `created_date` DATETIME NULL,
  `last_updated` DATETIME NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_renewal_intents_request_id` (`request_id`),
  KEY `idx_renewal_intents_branch_month_status` (`branch_id`, `renewal_month`, `interest_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Deposit Transactions (16 columns)
CREATE TABLE IF NOT EXISTS `deposit_transactions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `voucher_number` VARCHAR(160) NULL,
  `transaction_date` DATETIME NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `member_id` VARCHAR(160) NULL,
  `student_name` VARCHAR(200) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `transaction_type` VARCHAR(160) NULL,
  `transaction_amount` DECIMAL(12,2) NULL,
  `payment_mode` VARCHAR(160) NULL,
  `reference_number` VARCHAR(160) NULL,
  `remarks` TEXT NULL,
  `balance_before` DECIMAL(12,2) NULL,
  `balance_after` DECIMAL(12,2) NULL,
  `created_date` DATETIME NULL,
  `created_by` VARCHAR(160) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_deposit_transactions_voucher_number` (`voucher_number`),
  KEY `idx_deposit_transactions_member_date` (`member_id`, `transaction_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Settings (2 columns)
CREATE TABLE IF NOT EXISTS `app_settings` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `setting` VARCHAR(100) NOT NULL,
  `value` TEXT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_app_settings_setting` (`setting`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Branches (10 columns)
CREATE TABLE IF NOT EXISTS `branches` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `city` VARCHAR(160) NULL,
  `address` TEXT NULL,
  `total_seats` SMALLINT UNSIGNED NULL,
  `monthly_fee` DECIMAL(12,2) NULL,
  `refundable_deposit` DECIMAL(12,2) NULL,
  `status` VARCHAR(160) NULL,
  `created_date` DATETIME NULL,
  `last_updated` DATETIME NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_branches_branch_id` (`branch_id`),
  KEY `idx_branches_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Registrations (30 columns)
CREATE TABLE IF NOT EXISTS `registrations` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `application_id` VARCHAR(160) NULL,
  `submitted_date` DATETIME NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `student_name` VARCHAR(200) NULL,
  `mobile_number` VARCHAR(50) NULL,
  `alternate_mobile` VARCHAR(50) NULL,
  `guardian_name` VARCHAR(200) NULL,
  `address` TEXT NULL,
  `course_exam` VARCHAR(160) NULL,
  `preferred_joining_date` DATE NULL,
  `emergency_contact` VARCHAR(50) NULL,
  `status` VARCHAR(160) NULL,
  `allocated_seat` SMALLINT UNSIGNED NULL,
  `monthly_fee` DECIMAL(12,2) NULL,
  `deposit_amount` DECIMAL(12,2) NULL,
  `payment_status` VARCHAR(160) NULL,
  `payment_mode` VARCHAR(160) NULL,
  `payment_reference` VARCHAR(160) NULL,
  `admin_remarks` TEXT NULL,
  `approved_date` DATETIME NULL,
  `member_id` VARCHAR(160) NULL,
  `father_name` VARCHAR(200) NULL,
  `gender` VARCHAR(160) NULL,
  `mail_id` VARCHAR(254) NULL,
  `aadhaar_number` VARCHAR(20) NULL,
  `qualification` TEXT NULL,
  `referral_source` VARCHAR(160) NULL,
  `photo_url` VARCHAR(2048) NULL,
  `photo_file_id` VARCHAR(255) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_registrations_application_id` (`application_id`),
  KEY `idx_registrations_branch_status` (`branch_id`, `status`),
  KEY `idx_registrations_mobile` (`mobile_number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Members (29 columns)
CREATE TABLE IF NOT EXISTS `members` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `member_id` VARCHAR(160) NULL,
  `application_id` VARCHAR(160) NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `student_name` VARCHAR(200) NULL,
  `mobile_number` VARCHAR(50) NULL,
  `alternate_mobile` VARCHAR(50) NULL,
  `guardian_name` VARCHAR(200) NULL,
  `address` TEXT NULL,
  `course_exam` VARCHAR(160) NULL,
  `emergency_contact` VARCHAR(50) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `joining_date` DATE NULL,
  `expiry_date` DATE NULL,
  `monthly_fee` DECIMAL(12,2) NULL,
  `deposit_amount` DECIMAL(12,2) NULL,
  `deposit_status` VARCHAR(160) NULL,
  `membership_status` VARCHAR(160) NULL,
  `created_date` DATETIME NULL,
  `last_updated` DATETIME NULL,
  `father_name` VARCHAR(200) NULL,
  `gender` VARCHAR(160) NULL,
  `mail_id` VARCHAR(254) NULL,
  `aadhaar_number` VARCHAR(20) NULL,
  `qualification` TEXT NULL,
  `referral_source` VARCHAR(160) NULL,
  `photo_url` VARCHAR(2048) NULL,
  `photo_file_id` VARCHAR(255) NULL,
  `deposit_received_date` DATE NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_members_member_id` (`member_id`),
  KEY `idx_members_branch_status` (`branch_id`, `membership_status`),
  KEY `idx_members_mobile` (`mobile_number`),
  UNIQUE KEY `uq_members_branch_seat` (`branch_id`, `seat_number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Seats (12 columns)
CREATE TABLE IF NOT EXISTS `seats` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `seat_record_id` VARCHAR(160) NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `seat_name` VARCHAR(255) NULL,
  `status` VARCHAR(160) NULL,
  `member_id` VARCHAR(160) NULL,
  `student_name` VARCHAR(200) NULL,
  `mobile_number` VARCHAR(50) NULL,
  `joining_date` DATE NULL,
  `expiry_date` DATE NULL,
  `remarks` TEXT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_seats_branch_status` (`branch_id`, `status`),
  KEY `idx_seats_member` (`member_id`),
  UNIQUE KEY `uq_seats_branch_seat` (`branch_id`, `seat_number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Payments (21 columns)
CREATE TABLE IF NOT EXISTS `payments` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `receipt_number` VARCHAR(160) NULL,
  `payment_date` DATE NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `member_id` VARCHAR(160) NULL,
  `student_name` VARCHAR(200) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `payment_type` VARCHAR(160) NULL,
  `period_from` DATE NULL,
  `period_to` DATE NULL,
  `monthly_fee` DECIMAL(12,2) NULL,
  `deposit` DECIMAL(12,2) NULL,
  `other_amount` DECIMAL(12,2) NULL,
  `total_amount` DECIMAL(12,2) NULL,
  `payment_mode` VARCHAR(160) NULL,
  `reference_number` VARCHAR(160) NULL,
  `remarks` TEXT NULL,
  `created_date` DATETIME NULL,
  `receipt_image_url` VARCHAR(2048) NULL,
  `receipt_image_file_id` VARCHAR(255) NULL,
  `upload_source` VARCHAR(160) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_payments_receipt_number` (`receipt_number`),
  KEY `idx_payments_branch_member_date` (`branch_id`, `member_id`, `payment_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Deposits (16 columns)
CREATE TABLE IF NOT EXISTS `deposits` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `deposit_id` VARCHAR(160) NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `member_id` VARCHAR(160) NULL,
  `student_name` VARCHAR(200) NULL,
  `seat_number` SMALLINT UNSIGNED NULL,
  `deposit_received` DECIMAL(12,2) NULL,
  `received_date` DATE NULL,
  `deposit_status` VARCHAR(160) NULL,
  `deduction_amount` DECIMAL(12,2) NULL,
  `deduction_reason` TEXT NULL,
  `refund_amount` DECIMAL(12,2) NULL,
  `refund_date` DATE NULL,
  `refund_mode` VARCHAR(160) NULL,
  `refund_reference` VARCHAR(160) NULL,
  `remarks` TEXT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_deposits_deposit_id` (`deposit_id`),
  KEY `idx_deposits_branch_member` (`branch_id`, `member_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Expenses (15 columns)
CREATE TABLE IF NOT EXISTS `expenses` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `expense_id` VARCHAR(160) NULL,
  `branch_id` VARCHAR(160) NULL,
  `branch_name` VARCHAR(200) NULL,
  `expense_date` DATE NULL,
  `category` VARCHAR(160) NULL,
  `description` TEXT NULL,
  `amount` DECIMAL(12,2) NULL,
  `payment_mode` VARCHAR(160) NULL,
  `reference_number` VARCHAR(160) NULL,
  `remarks` TEXT NULL,
  `created_date` DATETIME NULL,
  `status` VARCHAR(160) NULL,
  `cancelled_date` DATETIME NULL,
  `cancellation_reason` TEXT NULL,
  `last_updated` DATETIME NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_expenses_expense_id` (`expense_id`),
  KEY `idx_expenses_branch_date_status` (`branch_id`, `expense_date`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Excel worksheet: Audit Log (8 columns)
CREATE TABLE IF NOT EXISTS `audit_logs` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `log_id` VARCHAR(160) NULL,
  `date_and_time` DATETIME NULL,
  `branch_id` VARCHAR(160) NULL,
  `action` VARCHAR(160) NULL,
  `module` VARCHAR(160) NULL,
  `record_id` VARCHAR(255) NULL,
  `description` TEXT NULL,
  `user` VARCHAR(160) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_audit_logs_log_id` (`log_id`),
  KEY `idx_audit_logs_branch_date` (`branch_id`, `date_and_time`),
  KEY `idx_audit_logs_module_record` (`module`, `record_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- WhatsApp contact consent and Cloud API / webhook audit trail
CREATE TABLE IF NOT EXISTS `whatsapp_contacts` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `phone_e164` VARCHAR(24) NOT NULL,
  `display_name` VARCHAR(200) NULL,
  `branch_id` VARCHAR(160) NULL,
  `member_id` VARCHAR(160) NULL,
  `consent_status` VARCHAR(24) NOT NULL DEFAULT 'Not Opted In',
  `consent_source` VARCHAR(80) NULL,
  `consent_at` DATETIME NULL,
  `opted_out_at` DATETIME NULL,
  `last_inbound_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`), UNIQUE KEY `uq_whatsapp_contacts_phone` (`phone_e164`),
  KEY `idx_whatsapp_contacts_member` (`member_id`), KEY `idx_whatsapp_contacts_consent` (`consent_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `whatsapp_message_logs` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `provider_message_id` VARCHAR(255) NULL,
  `direction` VARCHAR(16) NOT NULL,
  `phone_e164` VARCHAR(24) NOT NULL,
  `display_name` VARCHAR(200) NULL,
  `event_key` VARCHAR(80) NULL,
  `message_text` TEXT NULL,
  `message_status` VARCHAR(40) NOT NULL,
  `provider_response` MEDIUMTEXT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`), UNIQUE KEY `uq_whatsapp_provider_message` (`provider_message_id`),
  KEY `idx_whatsapp_logs_phone_date` (`phone_e164`, `created_at`), KEY `idx_whatsapp_logs_status` (`message_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `whatsapp_sessions` (
  `phone_e164` VARCHAR(24) NOT NULL,
  `display_name` VARCHAR(200) NULL,
  `branch_id` VARCHAR(160) NULL,
  `conversation_state` VARCHAR(40) NOT NULL DEFAULT 'Idle',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `expires_at` DATETIME NULL,
  PRIMARY KEY (`phone_e164`),
  KEY `idx_whatsapp_sessions_expiry` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `whatsapp_inquiries` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `inquiry_id` VARCHAR(100) NOT NULL,
  `phone_e164` VARCHAR(24) NOT NULL,
  `display_name` VARCHAR(200) NULL,
  `branch_id` VARCHAR(160) NULL,
  `inquiry_text` TEXT NOT NULL,
  `course` VARCHAR(24) NULL,
  `inquiry_status` VARCHAR(30) NOT NULL DEFAULT 'New',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_whatsapp_inquiry_id` (`inquiry_id`),
  KEY `idx_whatsapp_inquiry_branch_status` (`branch_id`, `inquiry_status`),
  KEY `idx_whatsapp_inquiry_phone` (`phone_e164`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;

-- v1.14.0 WhatsApp admissions and student documents
CREATE TABLE IF NOT EXISTS wa_admission_drafts (
 phone VARCHAR(24) PRIMARY KEY, branch_id VARCHAR(160) NOT NULL, preferences VARCHAR(100) NOT NULL DEFAULT '', updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS wa_admissions (
 request_id VARCHAR(100) PRIMARY KEY, phone VARCHAR(24) NOT NULL, active_phone VARCHAR(24) UNIQUE, display_name VARCHAR(200) NOT NULL, branch_id VARCHAR(160) NOT NULL, preferences VARCHAR(100) NOT NULL DEFAULT '', preference VARCHAR(40) NOT NULL, proposed_amount DECIMAL(12,2) NOT NULL DEFAULT 0, monthly_fee DECIMAL(12,2) NOT NULL, deposit_due DECIMAL(12,2) NOT NULL, fee_due DECIMAL(12,2) NOT NULL DEFAULT 0, fee_collect DECIMAL(12,2) NOT NULL DEFAULT 0, deposit_collect DECIMAL(12,2) NOT NULL DEFAULT 0, joining_date DATE NULL, held_seat INT NULL, hold_until DATETIME NULL, status VARCHAR(40) NOT NULL DEFAULT 'New Request', remarks TEXT, form_token VARCHAR(64) UNIQUE, form_expires DATETIME NULL, application_id VARCHAR(160) UNIQUE, member_id VARCHAR(160) UNIQUE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, KEY idx_admission_branch (branch_id,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS wa_admission_receipts (
 receipt_id VARCHAR(100) PRIMARY KEY, request_id VARCHAR(100) NOT NULL, message_id VARCHAR(255) UNIQUE, mime VARCHAR(40) NOT NULL, encrypted_file MEDIUMTEXT NOT NULL, status VARCHAR(24) NOT NULL DEFAULT 'Received', fee_paid DECIMAL(12,2) NOT NULL DEFAULT 0, deposit_paid DECIMAL(12,2) NOT NULL DEFAULT 0, utr VARCHAR(160) UNIQUE, payment_date DATE NULL, reason TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, reviewed_at DATETIME NULL, KEY idx_admission_receipt (request_id,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS wa_student_documents (
 member_id VARCHAR(160) NOT NULL, kind VARCHAR(20) NOT NULL, status VARCHAR(24) NOT NULL DEFAULT 'Pending', mime VARCHAR(40) NULL, encrypted_file MEDIUMTEXT NULL, reason TEXT, message_id VARCHAR(255) UNIQUE, received_at DATETIME NULL, reviewed_at DATETIME NULL, consent_at DATETIME NULL, consent_source VARCHAR(80) NULL, PRIMARY KEY(member_id,kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS wa_document_profiles (
 member_id VARCHAR(160) PRIMARY KEY, phone VARCHAR(24) NOT NULL, branch_id VARCHAR(160) NOT NULL, token VARCHAR(64) UNIQUE NOT NULL, token_expires DATETIME NOT NULL, paused TINYINT NOT NULL DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, KEY idx_doc_phone(phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS wa_admission_outbox (
 event_id VARCHAR(160) PRIMARY KEY, phone VARCHAR(24) NOT NULL, display_name VARCHAR(200) NOT NULL, event_key VARCHAR(80) NOT NULL, message_text TEXT NOT NULL, reference_id VARCHAR(160) NOT NULL, status VARCHAR(24) NOT NULL DEFAULT 'Pending', error_text TEXT, provider_message_id VARCHAR(255) NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, KEY idx_outbox_status(status,created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS wa_member_payments (
 id CHAR(36) PRIMARY KEY, active_key CHAR(64) UNIQUE, member_id VARCHAR(160) NOT NULL, branch_id VARCHAR(160) NOT NULL, phone VARCHAR(24) NOT NULL, kind VARCHAR(12) NOT NULL, bill_month VARCHAR(7) NOT NULL DEFAULT '', requested_amount DECIMAL(12,2) NOT NULL, mode VARCHAR(8), status VARCHAR(24) NOT NULL, mime VARCHAR(40), encrypted_file MEDIUMTEXT, message_id VARCHAR(255) UNIQUE, approved_amount DECIMAL(12,2), receipt_number VARCHAR(160), reason TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, reviewed_at DATETIME NULL, KEY idx_wp_branch(branch_id,status), KEY idx_wp_member(member_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS wa_payment_utrs (utr VARCHAR(160) PRIMARY KEY,request_id VARCHAR(160) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS subscription_plans (application_id VARCHAR(160) PRIMARY KEY, declared_end DATE NULL, requested_end DATE NULL, exit_state VARCHAR(30) NOT NULL DEFAULT 'None', actual_end DATE NULL, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS subscription_responses (member_id VARCHAR(160) NOT NULL, bill_month CHAR(7) NOT NULL, response VARCHAR(30) NOT NULL DEFAULT 'Pending', updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY(member_id,bill_month)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS deposit_refund_vouchers (voucher_number VARCHAR(160) PRIMARY KEY,member_id VARCHAR(160) NOT NULL,upi_reference VARCHAR(160) UNIQUE NULL,details JSON NOT NULL,created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS deposit_refund_proofs (voucher_number VARCHAR(160) PRIMARY KEY,mime VARCHAR(100) NOT NULL,encrypted_file MEDIUMTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wa_daily_payments (request_id VARCHAR(160) PRIMARY KEY,phone VARCHAR(30) NOT NULL,display_name VARCHAR(200),branch_id VARCHAR(160) NOT NULL,visit_date DATE NOT NULL,status VARCHAR(40) NOT NULL,mode VARCHAR(20),mime VARCHAR(100),encrypted_file MEDIUMTEXT,reason TEXT,payment_date DATE,reference_number VARCHAR(160),receipt_number VARCHAR(160) UNIQUE,delivery_status VARCHAR(200),application_id VARCHAR(160) UNIQUE,UNIQUE KEY uq_daily_phone_branch_date(phone,branch_id,visit_date)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- v1.16.2: prospective student courses and persistent manual chat
CREATE TABLE IF NOT EXISTS whatsapp_visitor_profiles (
  phone_e164 VARCHAR(24) NOT NULL PRIMARY KEY,
  course VARCHAR(24) NULL,
  manual_chat TINYINT(1) NOT NULL DEFAULT 0,
  chat_started_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_wa_manual_chat (manual_chat,chat_started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- v1.16.3 Student Requests (additive; existing data retained)
CREATE TABLE IF NOT EXISTS wa_student_requests (
 request_id VARCHAR(100) NOT NULL PRIMARY KEY, member_id VARCHAR(160) NOT NULL,
 phone VARCHAR(24) NOT NULL, branch_id VARCHAR(160) NOT NULL, source_seat SMALLINT UNSIGNED NULL,
 kind VARCHAR(24) NOT NULL, category VARCHAR(80) NULL, description TEXT NOT NULL,
 target_branch_id VARCHAR(160) NULL, target_seat SMALLINT UNSIGNED NULL,
 status VARCHAR(24) NOT NULL DEFAULT 'Pending', staff_note TEXT NULL,
 mime VARCHAR(80) NULL, encrypted_file MEDIUMTEXT NULL,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at DATETIME NULL,
 KEY idx_student_req_branch_status(branch_id,status,created_at), KEY idx_student_req_member(member_id,kind,status)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wa_waiting_list (id VARCHAR(64) PRIMARY KEY,phone VARCHAR(24) NOT NULL,display_name VARCHAR(200),branch_id VARCHAR(160) NOT NULL,course VARCHAR(24),status VARCHAR(20) NOT NULL DEFAULT 'Waiting',created_at DATETIME DEFAULT CURRENT_TIMESTAMP,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, UNIQUE KEY uq_wait_phone_branch(phone,branch_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- v1.17.0-rc.2: admin workspace (lazy initialization on first use)
CREATE TABLE IF NOT EXISTS wa_admin_read (phone VARCHAR(24) PRIMARY KEY,last_read_id BIGINT UNSIGNED NOT NULL DEFAULT 0,closed_through_id BIGINT UNSIGNED NULL,assigned_to VARCHAR(80) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS wa_admin_enquiry_notes (inquiry_id VARCHAR(100) PRIMARY KEY,note VARCHAR(2000) NOT NULL DEFAULT '',followup_date DATE NULL,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS wa_admin_quick_replies (id VARCHAR(64) PRIMARY KEY,title VARCHAR(80) NOT NULL,body VARCHAR(2000) NOT NULL,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
