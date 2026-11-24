function safe(value) {
  return String(value ?? "—").normalize("NFKD").replace(/[^\x20-\x7E]/g, "?")
    .replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)").replace(/[\r\n]+/g, " ");
}

function wrap(value, width) {
  const source = String(value ?? "—").trim() || "—";
  const words = source.split(/\s+/);
  const lines = [];
  let current = "";
  for (const word of words) {
    if (word.length > width) {
      if (current) { lines.push(current); current = ""; }
      for (let index = 0; index < word.length; index += width) lines.push(word.slice(index, index + width));
      continue;
    }
    const next = current ? `${current} ${word}` : word;
    if (next.length > width) { lines.push(current); current = word; }
    else current = next;
  }
  if (current) lines.push(current);
  return lines.length ? lines : ["—"];
}

function pad(value, width) {
  return String(value ?? "").padEnd(width, " ");
}

function makeStudentLines(row) {
  const cells = [
    wrap(row.fullName, 25),
    wrap(row.guardianName, 22),
    wrap(row.applicationNumber, 19),
    wrap(row.studentPhone, 14),
    wrap(row.guardianPhone, 14),
    wrap(`${row.marksObtained}/${row.totalMarks}`, 9),
    wrap(`${Number(row.scholarshipPercentage || 0)}%`, 10),
  ];
  const height = Math.max(...cells.map((cell) => cell.length));
  return Array.from({ length: height }, (_, index) =>
    `${pad(cells[0][index] || "", 25)} ${pad(cells[1][index] || "", 22)} ${pad(cells[2][index] || "", 19)} ${pad(cells[3][index] || "", 14)} ${pad(cells[4][index] || "", 14)} ${pad(cells[5][index] || "", 9)} ${pad(cells[6][index] || "", 10)}`
  );
}

export function downloadAcstResultSheetPdf(session, group, sourceRows) {
  const rows = (sourceRows || []).filter((row) => row.isPublished && row.marksObtained != null);
  const header = [
    "Y.K. CLASSES - ACST RESULT SHEET",
    `Session: ${session?.sessionName || "ACST Examination"}`,
    `Exam date: ${session?.examDate || "—"}`,
    `Group: ${group?.className || group?.classCode || "Class"} / ${group?.courseName || "Course"}`,
    `Published students: ${rows.length}`,
    "",
    `${pad("STUDENT NAME", 25)} ${pad("FATHER / GUARDIAN", 22)} ${pad("APPLICATION NO.", 19)} ${pad("STUDENT MOBILE", 14)} ${pad("GUARDIAN MOBILE", 14)} ${pad("MARKS", 9)} ${pad("SCHOLARSHIP", 10)}`,
    "-".repeat(122),
  ].map(safe);

  const pages = [];
  let currentPage = [...header];
  let bodyLines = 0;
  for (const row of rows) {
    const studentLines = makeStudentLines(row).map(safe);
    if (bodyLines + studentLines.length > 38 && bodyLines > 0) {
      pages.push(currentPage);
      currentPage = [...header];
      bodyLines = 0;
    }
    currentPage.push(...studentLines);
    bodyLines += studentLines.length;
  }
  if (currentPage.length || !pages.length) pages.push(currentPage.length ? currentPage : [...header, "No published results found."]);

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ];
  pages.forEach((page, index) => {
    const contentId = 4 + index * 2;
    const pageId = 5 + index * 2;
    const content = ["BT", "/F1 6 Tf", "24 570 Td", ...page.map((line, lineIndex) => `${lineIndex === 0 ? "" : "0 -12 Td "}(${line}) Tj`), "ET"].join("\n");
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
  });

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => { pdf += `${String(offset).padStart(10, "0")} 00000 n \n`; });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
  const anchor = document.createElement("a");
  const file = `${session?.sessionName || "ACST"}-${group?.classCode || "Class"}-${group?.courseName || "Course"}-Results`.replace(/[^a-z0-9-_]+/gi, "-");
  anchor.href = url;
  anchor.download = `${file}.pdf`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}
