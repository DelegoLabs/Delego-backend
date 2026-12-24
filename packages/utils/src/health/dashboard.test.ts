import { describe, expect, it } from "vitest";
import { renderDashboard } from "./dashboard.js";

describe("renderDashboard", () => {
  it("renders service name and status classes for healthy/degraded/unhealthy", () => {
    const html = renderDashboard("My Service <X>");
    expect(html).toContain("My Service &lt;X&gt; — Health Dashboard");
    expect(html).toContain('.badge.degraded');
    expect(html).toContain('.badge.unhealthy');
    expect(html).toContain('card.className = "card " + check.status;');
    expect(html).toContain('overall.className = "badge " + (data.status === "ok" ? "healthy" : data.status);');
  });

  it("includes auto-refresh and escaped error rendering", () => {
    const html = renderDashboard("svc");
    expect(html).toContain("setInterval(refresh, 5000)");
    expect(html).toContain("function escapeHtml");
    expect(html).toContain("Failed to load health");
  });
});
