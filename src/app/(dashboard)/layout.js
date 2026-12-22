import { DashboardLayout } from "@/shared/components";

export default function DashboardRootLayout({ children }) {
  return <DashboardLayout protectedReadOnly={Boolean(process.env.PIPOROUTER_PROTECTED_READ_DIR)}>{children}</DashboardLayout>;
}

