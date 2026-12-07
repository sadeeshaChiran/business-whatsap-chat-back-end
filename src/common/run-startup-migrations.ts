import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { Client } from 'pg';
import { getDatabaseSsl, getSupabaseDatabaseUrl } from './supabase-database';

const MIGRATION_FILES = [
  'supabase_product_image_url.sql',
  'supabase_product_gallery_weight.sql',
  'supabase_drop_secondary_prices.sql',
  'supabase_product_variant_image_match.sql',
  'supabase_product_variant_price_match.sql',
  'supabase_meta_page_connections.sql',
  'supabase_agent_routing.sql',
  'supabase_conversation_lead_stage.sql',
  'supabase_agent_last_read_at.sql',
  'supabase_agent_accept_sticky.sql',
  'supabase_agent_cover.sql',
  'supabase_whatsapp_channel_history.sql',
  'supabase_chat_quick_replies.sql',
  'supabase_agent_routing_company_settings.sql',
  'supabase_whatsapp_provider.sql',
  'supabase_whatsapp_meta_verify_token.sql',
  'supabase_whatsapp_meta_webhook_base.sql',
  'supabase_whatsapp_message_dedup.sql',
  'supabase_bot_message_delivery_status.sql',
  'supabase_evolution_read_messages.sql',
  'supabase_bot_channel_user_company_scope.sql',
  'supabase_meta_message_account_scope.sql',
  'supabase_bot_order_note_labels.sql',
  'supabase_bot_customer_notes.sql',
  'supabase_bot_customer_note_checked.sql',
  'supabase_company_extensions.sql',
  'supabase_automation_flows.sql',
  'supabase_packages_bot_off.sql',
  'supabase_sales_bot.sql',
  'supabase_sales_bot_products.sql',
  'supabase_sales_bot_orders.sql',
  'supabase_platform_packages.sql',
  'supabase_platform_billing.sql',
  'supabase_platform_admin.sql',
  'supabase_verification.sql',
  'supabase_crm.sql',
  'supabase_mobile.sql',
  'supabase_marketing.sql',
  'supabase_package_limits.sql',
  'supabase_availability.sql',
  'supabase_social.sql',
  'supabase_security.sql',
  'supabase_package_offers.sql',
  'supabase_marketing_campaigns.sql',
  'supabase_message_reply.sql',
  'supabase_bot_feedback.sql',
  'supabase_followups.sql',
  'supabase_free_delivery.sql',
  'supabase_package_services.sql',
  'supabase_simulator_test_numbers.sql',
  'supabase_booking_slots.sql',
  'supabase_zone_weight_rounding.sql',
  'supabase_booking_changes.sql',
  'supabase_agent_work.sql',
  'supabase_crm_marketing_social.sql',
  'supabase_flows_forms.sql',
  'supabase_trials_custom_packages.sql',
  'supabase_ad_clicks.sql',
  'supabase_customer_journeys.sql',
  'supabase_web_push.sql',
  'supabase_oct17_updates.sql',
  'supabase_oct18_photo_match.sql',
  'supabase_product_brand.sql',
  'supabase_ai_usage_detail.sql',
  'supabase_stock_reports.sql',
  'supabase_whatsapp_numbers.sql',
  'supabase_notification_preferences.sql',
  'supabase_social_video.sql',
  'supabase_tiktok.sql',
  'supabase_telegram.sql',
  'supabase_telegram_2.sql',
  'supabase_customer_app.sql',
  'supabase_customer_app_2.sql',
  'supabase_customer_app_3.sql',
  'supabase_customer_app_4.sql',
  'supabase_customer_app_5.sql',
  'supabase_customer_app_6.sql',
  'supabase_sms_1.sql',
  'supabase_sms_2.sql',
  'supabase_team_email.sql',
  'supabase_feature_access.sql',
  'supabase_paypal.sql',
  'supabase_paymentslk.sql',
  'supabase_system_senders.sql',
  'supabase_social_post_ai.sql',
  'supabase_open_api.sql',
  'supabase_inbox_privacy_number_agents.sql',
  'supabase_product_size_charts.sql',
  'supabase_order_numbers.sql',
  'supabase_training_files.sql',
  'supabase_comment_ref.sql',
  // after the order tables exist (fresh installs too)
  'supabase_order_waiting_status.sql',
  'supabase_open_api_updated.sql',
  'supabase_ai_helper.sql',
  'supabase_ai_reports.sql',
  'supabase_bot_off_forever.sql',
] as const;

function migrationDir(): string | null {
  const candidates = [
    resolve(process.cwd(), 'migrations'),
    resolve(__dirname, '../../migrations'),
    resolve(__dirname, '../../../migrations'),
];

  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir;
    }
  }

  return null;
}

/**
 * Splits a migration file into statements at ";" – but not inside '…', "…" or dollar-quoted
 * blocks ($$ … $$ / $tag$ … $tag$, used by DO blocks and functions).
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let dollarTag: string | null = null;

  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];

    if (!inSingleQuote && !inDoubleQuote && char === '$') {
      const match = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        if (dollarTag === null) dollarTag = tag;
        else if (dollarTag === tag) dollarTag = null;
        current += tag;
        i += tag.length - 1;
        continue;
      }
    }
    if (dollarTag === null) {
      if (char === "'" && !inDoubleQuote) {
        inSingleQuote = !inSingleQuote;
      } else if (char === '"' && !inSingleQuote) {
        inDoubleQuote = !inDoubleQuote;
      }
      if (char === ';' && !inSingleQuote && !inDoubleQuote) {
        const statement = current.trim();
        if (statement) statements.push(statement);
        current = '';
        continue;
      }
    }
    current += char;
  }

  const tail = current.trim();
  if (tail) {
    statements.push(tail);
  }

  return statements;
}

export async function runStartupMigrations(): Promise<void> {
  const databaseUrl = getSupabaseDatabaseUrl();
  if (!databaseUrl) {
    return;
  }

  const dir = migrationDir();
  if (!dir) {
    console.warn('[migrations] migrations folder not found; skipping');
    return;
  }

  const client = new Client({
    connectionString: databaseUrl,
    ssl: getDatabaseSsl(),
  });

  try {
    await client.connect();

    for (const filename of MIGRATION_FILES) {
      const filePath = resolve(dir, filename);
      if (!existsSync(filePath)) {
        if (filename === 'supabase_meta_message_account_scope.sql') {
          throw new Error(`Required migration missing: ${filename}`);
        }
        console.warn(`[migrations] missing file: ${filename}`);
        continue;
      }

      const sql = readFileSync(filePath, 'utf8');
      for (const statement of splitSqlStatements(sql)) {
        if (!statement) {
          continue;
        }
        try {
          await client.query(statement);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (filename === 'supabase_meta_message_account_scope.sql') {
            throw error;
          }
          console.warn(
            `[migrations] skipped statement in ${filename}: ${message}`,
          );
        }
      }
      console.log(`[migrations] applied ${filename}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[migrations] startup migrations failed: ${message}`);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}
