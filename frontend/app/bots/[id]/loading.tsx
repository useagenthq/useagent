import { PageLoading } from "@/components/shell/page-loading";

/**
 * Skeleton for one bot's page, rendered inside the persistent bots shell. It is also
 * where a link prefetch stops, so warming a bot link never runs the bot loader on the server.
 */
export default function BotDetailLoading() {
  return <PageLoading />;
}
