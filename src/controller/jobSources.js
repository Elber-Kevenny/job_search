import { load } from "cheerio";

const normalize = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const plainText = (value) =>
  load(String(value ?? ""))
    .text()
    .replace(/\s+/g, " ")
    .trim();

const matchesSearch = (keyword, values) => {
  const terms = normalize(keyword).split(" ").filter(Boolean);
  const content = normalize(values.join(" "));
  return terms.every((term) => content.includes(term));
};

const fetchHtml = async (url) => {
  const response = await fetch(url, {
    headers: { Accept: "text/html" },
  });

  if (!response.ok) {
    throw new Error(`Job source request failed (${response.status}): ${url}`);
  }

  return response.text();
};

const getJobPosting = ($) => {
  let posting;

  const visit = (value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object" || posting) return;

    const types = Array.isArray(value["@type"])
      ? value["@type"]
      : [value["@type"]];
    if (types.includes("JobPosting")) {
      posting = value;
      return;
    }

    Object.values(value).forEach(visit);
  };

  $('script[type="application/ld+json"]').each((_, script) => {
    try {
      visit(JSON.parse($(script).text()));
    } catch (error) {
      console.warn("Ignoring malformed JSON-LD job data.", error);
    }
  });

  return posting;
};

const enrichJobDetails = async (jobs) => {
  const enrichedJobs = [];

  for (const job of jobs.slice(0, 20)) {
    try {
      const $ = load(await fetchHtml(job.url));
      const posting = getJobPosting($);
      const headerText = $("main")
        .text()
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 1200);
      const description =
        plainText(posting?.description) ||
        $("#JobDescription").text().replace(/\s+/g, " ").trim() ||
        $("main").text().replace(/\s+/g, " ").trim() ||
        job.description;
      const employmentType = Array.isArray(posting?.employmentType)
        ? posting.employmentType.join(", ")
        : posting?.employmentType;
      const contractType = /\bCLT\b/i.test(headerText)
        ? "CLT"
        : /\bPJ\b/i.test(headerText)
          ? "PJ"
          : employmentType || job.contractType;
      const remote =
        posting?.jobLocationType === "TELECOMMUTE" ? "Remoto" : job.remote;
      const locations = Array.isArray(posting?.jobLocation)
        ? posting.jobLocation
        : posting?.jobLocation
          ? [posting.jobLocation]
          : [];
      const location =
        locations
          .map((place) => {
            const address = place.address;
            if (!address) return "";

            const locality = address.addressLocality || "";
            const region = address.addressRegion || "";
            const country = ["bra", "brasil", "brazil"].includes(
              normalize(address.addressCountry),
            )
              ? "Brasil"
              : address.addressCountry;
            const parts = [locality];
            if (region && !normalize(locality).includes(normalize(region))) {
              parts.push(region);
            }
            if (country && !normalize(locality).includes(normalize(country))) {
              parts.push(country);
            }
            return parts.filter(Boolean).join(", ");
          })
          .filter(Boolean)
          .join("; ") ||
        (Array.isArray(posting?.applicantLocationRequirements)
          ? posting.applicantLocationRequirements
              .map((place) => place.name)
              .filter(Boolean)
              .join(", ")
          : posting?.applicantLocationRequirements?.name);

      enrichedJobs.push({
        ...job,
        company: posting?.hiringOrganization?.name || job.company,
        description,
        publicationDate: posting?.datePosted || job.publicationDate,
        remote,
        contractType,
        seniority:
          job.seniority ||
          headerText.match(
            /\b(Júnior|Junior|Pleno|Sênior|Senior|Especialista|Lead)\b/i,
          )?.[0],
        location,
      });
    } catch (error) {
      console.warn(`Could not load job details for ${job.url}.`, error);
      enrichedJobs.push(job);
    }
  }

  return enrichedJobs;
};

const getVagasComJobs = async (keyword) => {
  const url = new URL("https://www.vagas.com.br/vagas/pesquisas");
  url.searchParams.set("q", keyword);
  url.searchParams.set("ordenar_por", "mais_recentes");
  const $ = load(await fetchHtml(url));

  const jobs = $("li.vaga")
    .map((_, card) => {
      const listing = $(card);
      const link = listing.find('a[href^="/vagas/"]').first();
      const text = listing.text().replace(/\s+/g, " ").trim();
      const date =
        listing.find("time[datetime]").attr("datetime") ||
        listing.find("time").text().trim();

      return {
        title: link.text().trim(),
        company: listing.find(".emprVaga").text().trim(),
        url: link.attr("href")
          ? new URL(link.attr("href"), "https://www.vagas.com.br").href
          : undefined,
        description: text,
        publicationDate: date || undefined,
        contractType: /\bCLT\b/i.test(text)
          ? "CLT"
          : /\bPJ\b/i.test(text)
            ? "PJ"
            : undefined,
        seniority: listing.find(".nivelVaga").text().trim() || undefined,
        source: "Vagas.com",
      };
    })
    .get()
    .filter((job) => job.title && job.url);

  return enrichJobDetails(jobs);
};

const getGeekHunterJobs = async (keyword) => {
  const jobs = new Map();

  for (let page = 1; page <= 3; page++) {
    const url = new URL("https://www.geekhunter.com/pt/vagas?searchTerm=");
    if (page > 1) url.searchParams.set("page", String(page));
    const $ = load(await fetchHtml(url));

    $("a[href*='/jobs/']").each((_, anchor) => {
      const link = $(anchor);
      const card = link
        .parents("div")
        .toArray()
        .find((element) => {
          const text = $(element).text().replace(/\s+/g, " ").trim();
          return (
            text.length > 250 &&
            text.length < 5000 &&
            /(Publicada|Atualizada)\s+há/i.test(text)
          );
        });
      const text = $(card || anchor)
        .text()
        .replace(/\s+/g, " ")
        .trim();

      if (!matchesSearch(keyword, [link.text(), text])) return;

      const url = new URL(link.attr("href"), "https://www.geekhunter.com").href;
      const publicationDate = text.match(
        /(?:Publicada|Atualizada)\s+há\s+\d+\s+(?:minutos?|horas?|dias?|semanas?|meses?|anos?)/i,
      )?.[0];
      const seniority = text.match(
        /\b(Júnior|Junior|Pleno|Sênior|Senior|Especialista|Lead)\b/i,
      )?.[0];

      jobs.set(url, {
        title: link.text().trim(),
        url,
        description: text,
        publicationDate,
        remote: /\bRemoto\b/i.test(text)
          ? "Remoto"
          : /\bHíbrido\b/i.test(text)
            ? "Híbrido"
            : undefined,
        seniority,
        source: "GeekHunter",
      });
    });
  }

  return enrichJobDetails([...jobs.values()]);
};

const getJobicyJobs = async (keyword) => {
  const url = new URL("https://jobicy.com/api/v2/remote-jobs");
  url.searchParams.set("count", "50");
  url.searchParams.set("geo", "Brazil");

  const normalizedKeyword = normalize(keyword);
  const tag = [
    ["typescript", "typescript"],
    ["javascript", "javascript"],
    ["react", "react"],
    ["node js", "nodejs"],
    ["angular", "angular"],
    ["next js", "nextjs"],
  ].find(([term]) => normalizedKeyword.includes(term))?.[1];

  if (tag) {
    url.searchParams.set("tag", tag);
  }

  const response = await fetch(url, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Job source request failed (${response.status}): ${url}`);
  }

  const { jobs = [] } = await response.json();

  return jobs
    .filter(
      (job) =>
        /brazil/i.test(job.jobGeo || "") &&
        matchesSearch(keyword, [
          job.jobTitle,
          job.jobExcerpt,
          job.jobDescription,
          ...(job.jobIndustry || []),
        ]),
    )
    .map((job) => ({
      title: job.jobTitle,
      company: job.companyName,
      url: job.url,
      description: plainText(job.jobDescription || job.jobExcerpt),
      publicationDate: job.pubDate,
      remote: job.jobGeo,
      contractType: (job.jobType || []).join(", "),
      seniority: job.jobLevel,
      source: "Jobicy",
    }));
};

export const isBrazilJobSource = (name) =>
  ["vagas.com", "geekhunter", "jobicy"].includes(name);

export const fetchBrazilJobs = async (name, keyword) => {
  switch (name) {
    case "vagas.com":
      return getVagasComJobs(keyword);
    case "geekhunter":
      return getGeekHunterJobs(keyword);
    case "jobicy":
      return getJobicyJobs(keyword);
    default:
      return [];
  }
};
