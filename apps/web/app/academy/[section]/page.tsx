import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { academyPreviewAllowed } from "../../../lib/academy-catalog";

export const dynamic = "force-dynamic";
export const metadata = { title: "Academy learning preview", robots: { index: false, follow: false } };

const modules = {
  courses: { title: "Online course catalogue", description: "Explore academic and competitive learning pathways.", categories: ["Classes 6–10", "Classes 11–12", "Competitive exams"], empty: "No verified online courses are published yet. Course prices, enrolment and lesson access are not enabled in this preview." },
  faculty: { title: "Our faculty", description: "Meet the educators behind Being Brilliant Academy.", categories: ["Mathematics", "Physics", "Chemistry", "Biology", "Commerce"], empty: "Faculty profiles will appear after qualifications, teaching details and publication consent are verified." },
  results: { title: "Academic results", description: "Student achievements and examination performance.", categories: ["Board examinations", "Competitive examinations"], empty: "No verified results have been published. Student information will only be displayed with appropriate consent." },
  resources: { title: "Free study materials", description: "Find revision resources for your learning goals.", categories: ["Notes", "Previous-year questions", "Sample papers", "Practice assignments"], empty: "No approved downloadable materials are published yet. Resources will be added after content and distribution rights are checked." },
} as const;
type Module = keyof typeof modules;
function isModule(value: string): value is Module {
  return Object.prototype.hasOwnProperty.call(modules, value);
}

export default async function AcademyModule({ params }: { params: Promise<{ section: string }> }) {
  const host = (await headers()).get("host") ?? "";
  if (!academyPreviewAllowed(host, process.env.BBA_ACADEMY_PREVIEW)) notFound();
  const { section: module } = await params;
  if (!isModule(module)) notFound();
  const item = modules[module];
  return <div className="min-h-screen bg-slate-50 text-slate-900">
    <header className="border-b bg-white"><div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-5"><Link href="/" className="font-black text-blue-900">BEING <span className="text-orange-700">BRILLIANT</span> ACADEMY</Link><Link href="/login" className="font-semibold text-blue-900">Student login</Link></div></header>
    <main id="main-content">
      <section className="bg-slate-950 px-5 py-16 text-white"><div className="mx-auto max-w-6xl"><p className="text-sm font-bold uppercase tracking-widest text-orange-300">Being Brilliant Learning</p><h1 className="mt-4 text-4xl font-black sm:text-5xl">{item.title}</h1><p className="mt-5 text-lg text-slate-200">{item.description}</p></div></section>
      <div className="mx-auto max-w-6xl px-5 py-10">
        <nav aria-label="Learning sections" className="flex flex-wrap gap-3">{Object.entries(modules).map(([key, value]) => <Link key={key} href={"/academy/" + key} aria-current={key === module ? "page" : undefined} className={key === module ? "rounded-lg bg-blue-900 px-4 py-3 font-bold text-white" : "rounded-lg border bg-white px-4 py-3 font-semibold text-blue-900"}>{value.title}</Link>)}</nav>
        <section className="mt-10"><h2 className="text-2xl font-bold">Planned categories</h2><ul className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{item.categories.map(category => <li key={category} className="rounded-xl border border-slate-200 bg-white p-5 font-semibold">{category}</li>)}</ul></section>
        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-7"><h2 className="text-xl font-bold">Publication status</h2><p className="mt-3 leading-relaxed text-slate-700">{item.empty}</p><Link href="/#admissions" className="mt-5 inline-block font-bold text-blue-900">Admission information →</Link></section>
      </div>
    </main>
    <footer className="bg-slate-950 px-5 py-6 text-center text-sm text-white">Being Brilliant Academy · Adhyay Eduventure Private Limited</footer>
  </div>;
}
