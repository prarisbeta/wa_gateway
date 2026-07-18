-- ============================================================================
-- MIGRASI: WhatsApp Business Official (Meta Cloud API) Multi-Account
--          + Instagram DM Inbox
-- Jalankan di database produksi (MariaDB 10.4+ / MySQL 8+).
-- Aman dijalankan berulang (idempotent) di MariaDB berkat IF NOT EXISTS.
-- ============================================================================

-- 1. Kolom kredensial Meta Cloud API per-akun di whatsapp_accounts
ALTER TABLE `whatsapp_accounts`
  ADD COLUMN IF NOT EXISTS `provider` ENUM('unofficial','official') NOT NULL DEFAULT 'unofficial' AFTER `name`,
  ADD COLUMN IF NOT EXISTS `waba_id` VARCHAR(64) DEFAULT NULL AFTER `provider`,
  ADD COLUMN IF NOT EXISTS `phone_number_id` VARCHAR(64) DEFAULT NULL AFTER `waba_id`,
  ADD COLUMN IF NOT EXISTS `display_phone_number` VARCHAR(32) DEFAULT NULL AFTER `phone_number_id`,
  ADD COLUMN IF NOT EXISTS `access_token` TEXT DEFAULT NULL AFTER `display_phone_number`,
  ADD COLUMN IF NOT EXISTS `webhook_verify_token` VARCHAR(64) DEFAULT NULL AFTER `access_token`;

-- Index untuk routing webhook masuk (lookup by phone_number_id)
ALTER TABLE `whatsapp_accounts`
  ADD INDEX IF NOT EXISTS `idx_phone_number_id` (`phone_number_id`);

-- 2. Tabel akun Instagram Bisnis (dipakai routes/instagram.js)
CREATE TABLE IF NOT EXISTS `instagram_accounts` (
  `id` INT(11) NOT NULL AUTO_INCREMENT,
  `user_id` INT(11) NOT NULL,
  `fb_page_id` VARCHAR(64) NOT NULL,
  `ig_account_id` VARCHAR(64) NOT NULL,
  `access_token` TEXT NOT NULL,
  `account_name` VARCHAR(100) DEFAULT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_ig_account` (`ig_account_id`),
  KEY `idx_ig_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 3. (OPSIONAL) Tambahkan menu "WA Official (API)" ke sidebar.
--    Sesuaikan nama kolom dengan tabel `menus` Anda bila berbeda.
INSERT INTO `menus` (`label`, `link`, `icon`, `role_access`, `ordering`)
SELECT 'WA Official (API)', 'meta-setup.html', 'fab fa-whatsapp', 'admin',
       IFNULL((SELECT MAX(m.ordering) + 1 FROM (SELECT ordering FROM menus) m), 99)
WHERE NOT EXISTS (SELECT 1 FROM `menus` WHERE `link` = 'meta-setup.html');
