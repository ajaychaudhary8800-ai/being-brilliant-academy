import Link from "next/link";
import { academySections } from "../lib/academy-catalog";

const programs = academySections.programs;
const branches = academySections.branches;
const nav = [{ href: "#programs", label: "Programs" }, { href: "#exams", label: "Competitive exams" }, { href: "#learning", label: "Online learning" }, { href: "#branches", label: "Branches" }, { href: "#admissions", label: "Admissions" }];

export function AcademyLanding() {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-5 sm:px-8">
          <a href="#main-content" className="text-xl font-black tracking-tight text-blue-900">BEING <span className="text-orange-700">BRILLIANT</span><span className="block text-xs font-semibold tracking-widest text-slate-600">ACADEMY</span></a>
          <nav aria-label="Academy navigation" className="flex flex-wrap gap-x-5 gap-y-3 text-sm font-semibold">{nav.map(item => <a key={item.href} href={item.href} className="hover:text-blue-800">{item.label}</a>)}</nav>
          <Link href="/login" className="rounded-lg border border-blue-900 px-4 py-2 text-sm font-bold text-blue-900">Student login</Link>
        </div>
      </header>
      <main id="main-content">
        <section className="bg-slate-950 text-white">
          <div className="mx-auto grid max-w-7xl gap-10 px-5 py-16 sm:px-8 lg:grid-cols-2 lg:py-24">
            <div>
              <p className="mb-5 text-sm font-bold uppercase tracking-widest text-orange-300">Classroom coaching · Digital learning</p>
              <h1 className="text-4xl font-black leading-tight tracking-tight sm:text-6xl">Build understanding. <span className="text-orange-300">Achieve brilliance.</span></h1>
              <p className="mt-6 max-w-xl text-lg leading-relaxed text-slate-200">Academic support and competitive examination preparation for students, with a focus on concepts, practice and consistent progress.</p>
              <div className="mt-8 flex flex-wrap gap-3"><a href="#admissions" className="rounded-xl bg-orange-300 px-6 py-3 font-bold text-slate-950">Explore admissions</a><a href="#programs" className="rounded-xl border border-slate-400 px-6 py-3 font-bold">View programs</a></div>
            </div>
            <div className="rounded-3xl border border-slate-700 bg-slate-900 p-7 sm:p-10">
              <p className="text-sm font-bold uppercase tracking-widest text-orange-300">Your learning pathway</p>
              {["Understand the concept", "Practise with purpose", "Assess your progress", "Prepare for the next milestone"].map((step, i) => <div key={step} className="mt-5 flex items-center gap-4 border-b border-slate-700 pb-5"><span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-800 font-bold">{i+1}</span><span className="font-semibold">{step}</span></div>)}
            </div>
          </div>
        </section>
        <section id="programs" className="mx-auto max-w-7xl scroll-mt-8 px-5 py-16 sm:px-8">
          <p className="text-sm font-bold uppercase tracking-widest text-blue-800">Academic programs</p><h2 className="mt-3 text-3xl font-black sm:text-4xl">Find your next learning goal</h2>
          <div className="mt-8 grid gap-5 md:grid-cols-3">{programs.map(program => <article key={program.title} className="rounded-2xl border border-slate-200 bg-white p-7"><h3 className="text-xl font-bold text-blue-900">{program.title}</h3><p className="mt-3 leading-relaxed text-slate-600">{program.description}</p><Link href={"/academy/programs/" + program.slug} className="mt-6 inline-block font-bold text-blue-800">Explore program →</Link></article>)}</div>
        </section>
        <section id="exams" className="mx-auto max-w-7xl px-5 pb-16 sm:px-8"><h2 className="text-3xl font-black">Competitive examination preparation</h2><div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{academySections.exams.map(exam => <Link key={exam.slug} href={"/academy/exams/" + exam.slug} className="rounded-xl border border-slate-200 bg-white p-6 font-bold text-blue-900">{exam.title} →</Link>)}</div></section>
        <section id="learning" className="bg-blue-50 px-5 py-16 sm:px-8"><div className="mx-auto max-w-7xl"><h2 className="text-3xl font-black">Being Brilliant Learning</h2><p className="mt-3 max-w-2xl text-slate-700">Our digital learning roadmap brings classroom concepts, revision and assessment into one student experience.</p><div className="mt-8 grid gap-4 md:grid-cols-3">{["Online courses", "Test series", "Study materials"].map(title => <article key={title} className="rounded-2xl bg-white p-6"><h3 className="text-xl font-bold">{title}</h3><p className="mt-3 text-sm text-slate-600">Public catalogue and enrolment availability will be confirmed before launch.</p></article>)}</div></div></section>
        <section aria-label="Academy learning resources" className="mx-auto grid max-w-7xl gap-4 px-5 py-10 sm:grid-cols-2 sm:px-8 lg:grid-cols-4">{[{slug:"courses",title:"Online courses"},{slug:"faculty",title:"Faculty profiles"},{slug:"results",title:"Academic results"},{slug:"resources",title:"Free study materials"}].map(item => <Link key={item.slug} href={"/academy/" + item.slug} className="rounded-xl border border-slate-200 bg-white p-6 font-bold text-blue-900">{item.title} →</Link>)}</section>
        <section id="branches" className="mx-auto max-w-7xl px-5 py-16 sm:px-8"><h2 className="text-3xl font-black">Our branches in Ghaziabad</h2><div className="mt-8 grid gap-4 sm:grid-cols-3">{branches.map(branch => <article key={branch.slug} className="rounded-2xl border border-slate-200 bg-white p-6"><h3 className="text-xl font-bold text-blue-900">{branch.title}</h3><p className="mt-2 text-slate-600">Being Brilliant Academy</p><Link href={"/academy/branches/" + branch.slug} className="mt-4 inline-block font-bold text-blue-800">Branch details →</Link></article>)}</div></section>
        <section id="admissions" className="bg-blue-900 px-5 py-14 text-white sm:px-8"><div className="mx-auto max-w-7xl"><h2 className="text-3xl font-black">Plan your next academic step</h2><p className="mt-4 max-w-2xl text-blue-100">Visit your preferred academy branch for counselling, batch availability and admission information. Online enquiry submission is not yet enabled.</p><a href="#branches" className="mt-6 inline-block rounded-xl bg-white px-5 py-3 font-bold text-blue-900">Find your branch</a></div></section>
      </main>
      <footer className="bg-slate-950 px-5 py-8 text-sm text-slate-300 sm:px-8"><div className="mx-auto flex max-w-7xl flex-wrap justify-between gap-4"><span>Being Brilliant Academy · Adhyay Eduventure Private Limited</span><a href="#main-content" className="font-semibold text-white">Back to top ↑</a></div></footer>
    </div>
  );
}
