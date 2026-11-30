import type { Metadata } from "next";
import { NewsIntelligenceDashboard } from "@/components/news/news-intelligence-dashboard";

export const metadata: Metadata = { title: "News Intelligence" };

export default function NewsPage() {
  return <NewsIntelligenceDashboard />;
}
