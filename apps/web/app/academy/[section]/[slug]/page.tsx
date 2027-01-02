import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { academySections, academyPreviewAllowed, isAcademySection } from "../../../../lib/academy-catalog";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false }, title: "Academy program preview" };

export default async function AcademyDetail({ params }: { params: Promise<{ section: string; slug: string }> }) {
  const host = (await headers()).get("host") ?? "";
  if (!academyPreviewAllowed(host, process.env.BBA_ACADEMY_PREVIEW)) notFound();
  const { section, slug } = await params;
  if (!isAcademySection(section)) notFound();
  const entry = academySections[section].find(item => item.slug === slug);
  if (!entry) notFound();

  return <div className="min-h-screen bg-slate-50 text-slate-900">
    <header className="border-b bg-white"><div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-5 py-5"><Link href="/" className="font-black text-blue-900">BEING <span className="text-orange-700">BRILLIANT</span> ACADEMY</Link><Link href="/#admissions" className="font-semibold text-blue-900">Admissions</Link></div></header>
    <main id="main-content">
      <section className="bg-slate-950 px-5 py-16 text-white"><div className="mx-auto max-w-5xl"><p className="text-sm font-bold uppercase tracking-widest text-orange-300">{section}</p><h1 className="mt-4 text-4xl font-black sm:text-5xl">{entry.title}</h1><p className="mt-5 text-lg text-slate-200">{entry.description}</p></div></section>
      <section className="mx-auto max-w-5xl px-5 py-12"><h2 className="text-2xl font-bold">{section === "branches" ? "Branch information" : "Preparation focus"}</h2><ul className="mt-6 grid gap-4 sm:grid-cols-2">{entry.topics.map(topic => <li key={topic} className="rounded-xl border border-slate-200 bg-white p-5 font-semibold">{topic}</li>)}</ul><p className="mt-8 text-slate-700">Confirm current batch availability, faculty, fees and schedules with the academy before enrolling.</p><Link href="/#admissions" className="mt-6 inline-block rounded-xl bg-blue-900 px-6 py-3 font-bold text-white">Admission information</Link></section>
      <section className="mx-auto max-w-5xl px-5 pb-12"><h2 className="text-xl font-bold">Explore more</h2><nav aria-label="Related academy pages" className="mt-4 flex flex-wrap gap-3">{academySections[section].filter(item => item.slug !== slug).map(item => <Link key={item.slug} href={"/academy/" + section + "/" + item.slug} className="rounded-lg border bg-white px-4 py-2 text-blue-900">{item.title}</Link>)}</nav></section>
    </main>
    <footer className="bg-slate-950 px-5 py-6 text-center text-sm text-white">Being Brilliant Academy · Adhyay Eduventure Private Limited</footer>
  </div>;
}
