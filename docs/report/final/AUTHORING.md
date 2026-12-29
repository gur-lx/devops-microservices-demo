# Final report: authoring contract

Master file: `final_report.tex` (report class, preamble, title page). It `\input`s one file per chapter from `chapters/`. Build from this folder with `~/.local/bin/tectonic final_report.tex`.

## Rules (GNDEC Major Project Report template, `Major_Project_Report_Template-1.pdf`)
- Use `\chapter{...}` for chapters and `\section` / `\subsection` inside them. Each chapter starts on a new page automatically.
- Figure captions go at the bottom and table captions at the top: put `\caption` after the figure content and before the table body.
- Combine graphs for the same parameter into one figure. Avoid single-series graphs.
- The conclusion is at most two pages.
- Diagrams use a white or light background. Prefer TikZ, using the shared styles in the preamble (`box`, `arr`, `darr`, `store`, `proc`, `ext`, `actor`, `st`, `zone`).
- No page may be more than half empty. Use `[htbp]` floats, enough prose, and no forced `\clearpage` inside chapters.
- Use British English (the template requires "English-British"), plain language, and real numbers from the repo. Never invent results. If evidence is missing, write `\todobox{what to capture}`.
- Cite with `\cite{key}`, using only the keys listed below.
- Paths: images live in `img/` (this folder), `../img/` (the midterm screenshots) and `../../synopsis/`. Write `\includegraphics{name.png}` without a directory.
- Do not edit `final_report.tex` or another agent's chapter file.

## Chapter files (TOC per template)
| File | Content |
|---|---|
| 00_frontmatter | Certificate (the signed AppSmartz original, pasted as an image), Candidate declaration, Abstract (≤1500 words), Acknowledgement, List of Figures, List of Tables, Abbreviations, Contents |
| 01_introduction | Ch 1: 1.1 Introduction to Project, 1.2 Project Category, 1.3 Objectives, 1.4 Problem Formulation, 1.5 Identification/Recognition of Need, 1.6 Existing System, 1.7 Proposed System, 1.8 Unique Features |
| 02_requirements | Ch 2: 2.1 Feasibility Study, 2.2 SRS, 2.3 Validation, 2.4 Expected Hurdles, 2.5 SDLC Model |
| 03_design | Ch 3: 3.1 Design Approach, 3.2 Detail Design, 3.3 Structured Tools (DFD 0/1, use case, sequence, activity), 3.4 UI Design, 3.5 Database Design (ER), 3.6 Methodology |
| 04_implementation | Ch 4: 4.1 Tools and Technologies, 4.2 Coding Standards, 4.3 Project Scheduling, 4.4 Testing Techniques and Test Plans, 4.5 Maintenance |
| 05_results | Ch 5: 5.1 UI Representation, 5.2 Snapshots with Details, 5.3 Backend Database Representation, 5.4 Performance, 5.5 Compose vs Kubernetes, 5.6 Bug tracking, 5.7 User feedback |
| 06_conclusion | Ch 6: Conclusion (≤2 pages), Future Scope (Table "Future Feature Suggestions") |
| 07_references | `\begin{thebibliography}` with the keys below, IEEE/GNDEC style |
| 08_appendix | Appendix A (Jenkinsfile stages), B (Compose vs K8s files), C (API endpoints), Annexure I/II |

## Shared evidence (written by the evidence agent to `data/` and `img/`)
- `img/load_latency.png`: p50/p95/p99 latency vs concurrency (10/25/50/100), combined for several endpoints. Label `fig:load-latency`.
- `img/load_throughput.png`: requests/s and error % vs concurrency, combined. Label `fig:load-throughput`.
- `img/test_coverage.png`: per-service test count and line coverage, combined. Label `fig:test-coverage`.
- `img/gantt.png`: project Gantt chart, June–Dec 2026. Label `fig:gantt`.
- `img/resource_usage.png`: per-container memory/CPU under load. Label `fig:resources`.
- `data/load_table.tex`: table "Performance Metrics Comparison", `\label{tab:load}`.
- `data/test_summary.tex`: table "Test Suite Summary", `\label{tab:tests}`.
- `data/validation_cases.tex`: table "Validation Test Cases", `\label{tab:validation}`.
- `data/bug_table.tex`: longtable "Bug Tracking Report", `\label{tab:bugs}`.
- `data/schedule_table.tex`: table "Module-Wise Implementation Schedule", `\label{tab:schedule}`.
- `data/numbers.md`: the raw numbers, for writers to quote.

Each `data/*.tex` file is a complete float (table environment with caption and label) or a longtable. Chapters include it with `\input{data/<file>}`.

## Citation keys (defined in 07_references)
newman2021, richardson2018, fowler2014, humble2010, forsgren2018, burns2022, garcia1987saga,
docker, compose, kubernetes, kustomize, kind, jenkins, sonarqube, trivy, nodejs, express, postgres,
rfc7519, provos1999bcrypt, prometheus, loki, grafana, nginx, rfc8555, letsencrypt, ansible, terraform,
openapi, jest, owasp2021, pcidss, twelvefactor, ab, kubeconform

## Fixed facts
- Student: Gurpiyar Singh, URN 2302529 (use the URN only; do not print the class roll number), B.Tech CSE batch 2023–2027, GNDEC Ludhiana.
- Training: AppSmartz, 2nd Floor, Quark City, Sector 75, Mohali, Punjab 160059. DevOps Intern from 29-06-2026 to 31-12-2026. Mentor Mr. Harshdeep Singla (Tech Lead). TR-104 Coordinator and Team (report submitted to): Prof. Jaswant Singh Taur, Prof. Harkomalpreet Kaur, Prof. Jagdeep Kaur, Dr. Lovejit Singh. There is no named college guide; do not name one. Principal Dr. Sehijpal Singh. HOD CSE Dr. Kiran Jyoti.
- Live site: https://learning.run.place. CI: https://jenkins.run.place (SonarQube at /sonar). Repo: https://github.com/gur-lx/devops-microservices-demo.
- 12 backend services, an API gateway and a frontend, plus PostgreSQL: 15 application containers in production Compose. Monitoring adds Prometheus, node-exporter, cAdvisor, Loki and Promtail, with Grafana on a local PC.
- 366 Jest tests, about 99.75% line coverage (verify with `npx jest --coverage`).
- Production uses Docker Compose (`docker-compose.prod.yml`), deployed by Jenkins over SSH. The alternative is Kubernetes (`kubernetes/`, Kustomize base and overlays, validated with kubeconform 114/114). The kind cluster test was run and passed on 14 Dec 2026 (see kubernetes/docs/verification.md).
