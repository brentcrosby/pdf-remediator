# PDF Remediator

PDF Remediator is an independent, experimental browser tool for repairing accessibility tags in PDFs with supported layouts. Files stay on your device. Verify each export before distribution. No government affiliation or endorsement.

## Try it

[Open the live application](https://brentcrosby.github.io/pdf-remediator/). The app compares the original and exported files using a [local preflight](PREFLIGHT.md) based on published PAC 3 examples, PDF/UA-1 failure conditions and project requirements. It includes separate manual checks and coverage gaps. Optional PAC observations are saved with the output fingerprint in downloaded reports.

Select **Choose folder** or drop a folder onto Documents. Subfolders are included. Check the file list before processing. Select **Auto** to repair tagged files and fully tag untagged files in the same run. Choose **Process PDFs**, then **Download ZIP**. ZIPs contain only PDFs by default. Enable **Include JSON reports in ZIP** before downloading to add matching reports. Individual reports remain available. Check for skipped files or errors before treating a batch as complete.

You can also select individual PDFs. Inspect the original pages and the detected format. Choose a mode and select **Process PDFs**. Review each result, save the new PDF and JSON report, or use **Download ZIP** for multiple results. The input is read-only.

| Mode | When to use it | What changes |
| --- | --- | --- |
| Repair existing tags | Recommended starting point for an Acrobat-tagged copy | Compares old associations to the layout, reuses compatible elements and corrects mismatched regions. Refreshes page markup and reverse indexes. |
| Auto | A mixed batch | Selects Strip and retag for recognized fillable checklists and the matching workflow for other files. |
| Strip and retag | Supported fillable forms and simple documents in General | Removes existing tags, reopens a verified untagged copy and builds a new tree from page content and field positions. |
| General | Unfamiliar layouts only | Repairs an existing tree or builds a new one from simple horizontal text, lists and regular tables. |
| Full auto-tagging | Experimental. Use an untagged file. | Derives a new structure from original text and graphic operations. |
| Strip tags | Creates a separate testing baseline | Removes structure, marked-content identifiers, reverse associations and previous PDF/UA identification. The result is deliberately inaccessible. |

### General processing

Leave **Auto** selected for mixed folders. **General** processes only unfamiliar files. Select a file to confirm the **Main heading (H1)** from its original text. Use **Review figures** to supply descriptions. Mark all figures decorative only when none conveys information. A separate title field controls metadata. A missing title no longer blocks processing. Check any inferred heading in Results. When the app cannot find suitable text, it exports a draft with the other repairs. The queue flags drafts and the ZIP includes them. Finish the H1 before distribution. Figures still require descriptions or an explicit decision to mark them decorative.

Look for **Auto → Strip and retag** in the queue. To force a fresh start on a supported form, select **Strip and retag** directly. The app works on a copy and keeps the controls fillable. In Results, **Download stripped copy** gives you the untagged intermediate PDF for comparison. Standalone form tags are placed in paragraphs during fresh tagging. The known unembedded standard checkbox font is embedded using a licensed equivalent and Unicode mapping. Other fonts without a matching embeddable program still require review. Only the final PDFs go into the batch ZIP unless you also request reports. Check the new reading order, headings, tables and field labels before using the output. This workflow leaves PDF/UA identification for external validation.

To preserve and repair existing form tags, select **General**. It supports individual or grouped controls, including common date and numeric formatting. Use an unsigned copy. Check tab order, field labels, formatting, attachments and reading order after export. If the form has no tags, try **Strip and retag**.

General preserves the reading order in a tagged file. On untagged pages it infers top-to-bottom order and uses typography, location and alignment. Review headings, list boundaries, table associations, figure meaning, recurring margins and links. Scans need OCR. Complex columns, uncertain drawings, forms, unsupported encodings and unresolved link targets can require Acrobat first. General skips automatic glyph removal and PDF/UA identification. Check local issues and run your independent validators before distribution.

**PDF/UA-1 identification is part of eligible downloads.** Leave all nine remediation options on. Each Repair or Full export removes inherited claims and checks its new structure. Eligible files get a fresh XMP identifier automatically. The result panel and JSON explain the decision per file, including in batches. Strip never adds an identifier. Limited repair and partial configurations do not add one automatically. In Results, select **Approve PDF/UA-1** to explicitly approve identification on a reviewed, tagged output. The app verifies the metadata-only edit and refreshes the output, ZIP and JSON report; it records manual approval separately from automatic eligibility. If checks block identification, the verified repair is still available when safe.

The identifier is a conformance claim. Local checks alone cannot establish accessibility. Keep exports in testing until the technical and human reviews are complete. **Acrobat Pro and PAC 3 verification remain outstanding.** See [the test guide](TESTING.md) for official report links, the matched trial, remaining checks and finalization.

### Set the PDF title

Select a PDF in Documents to review the title suggested from its filename and contents. Check the suggested fields before processing.

Edit any of the three fields to rebuild the title, or type directly in **Final PDF title**. Editing a part replaces any freeform title. **Reset suggestion** restores the original suggestion for this file. Fill in missing parts if a place or a single valid date could not be inferred.

The title fills the document title, description (Subject) and keywords. **Use this title for all table summaries** starts checked and replaces existing summaries as well. Clear it to use normal table-specific summaries, which can help readers distinguish funding grids. Leave the title blank for the original automatic behavior.

By default, edits affect the selected document only. For a mixed batch, load all PDFs, choose **Auto**, then enter a city and valid YYYYMMDD date on one file. **Apply city and date to all** replaces final titles throughout the current queue, including custom titles. Each file retains its own document label and summary preference. Files without a label are skipped. You can still edit individual titles afterward.

The title editor controls metadata. It leaves the printed heading, filename and page content intact. The metadata and summary switches still apply. Strip ignores the override. After changing a title, process the file again before downloading.

### Names and glyph review

Enable **Use PDF titles as filenames** to name downloaded PDFs after their titles. This also applies to ZIP contents and the matching report names. Files without an applied title keep their original names. Invalid filename characters are replaced and long names may be shortened.

Both filename options start off. Downloads keep the original PDF name, including its extension. Save outputs to a separate directory to avoid replacing originals. A browser can add a number to resolve conflicts. For duplicate names the ZIP uses separate numbered folders. Enable **Rename output PDFs by mode** to append the processing mode to either naming style.

**Auto-delete eligible flagged glyphs** starts on. The app removes eligible invalid characters from the export during processing. Turn it off before processing to keep them for review. Strip and limited repair leave characters alone.

Open **Review glyphs** in Results for a scrollable list of original page previews. Checked characters will be removed. Use **Select all eligible** or **Clear selection**, then **Apply changes** once to rebuild that file. Save any checker notes first. Manual choices persist for this file until you toggle automatic deletion or remove the file. Check the result against the original because a missing character may represent meaningful content.

**Review printed totals** lists differences between printed amounts and their sums. Compare them against the source for rounding, OCR or data problems. The app preserves printed values. This arithmetic caution alone does not block PDF/UA identification by default. Enable **Withhold PDF/UA ID if totals differ** before processing for a stricter policy, including one-dollar differences. A missing glyph, an unverified fiscal column or a broken header association can still block it.

### Edited copies and diagnostics

An Acrobat save may leave layer settings or an attachment index even after tag removal. **PDF diagnostics** shows technical flags and a fixed failure category. Supported layers and passive attachments are preserved. A real portfolio requires opening its individual report. Strip can retain hidden text layers, while the tagging modes stop when visibility makes reading order uncertain. See [troubleshooting](PREFLIGHT.md#when-processing-stops). Do not share a work PDF or full report to diagnose a technical flag.

## Validation

See the [testing guide](TESTING.md) for sample results, known limitations and steps to verify exports in Acrobat, PAC 3 and veraPDF.

## Local setup

Use Node.js 24 with npm. From the project root run the commands below.

~~~sh
npm ci
npm test
npm run dev
~~~

Open the loopback URL printed by Vite. PDF processing never needs a server. The development server only serves static application resources. To test the release build, run the following commands.

~~~sh
npm run build
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
~~~

Open [the local build](http://127.0.0.1:4173/). To package a self-contained desktop HTML file, run **npm run offline**. Open the resulting **PDF-Remediator.html** in the parent directory directly in your browser. No server, account, API key or internet access is needed for that copy. The offline packager is tied to the pinned Vite and PDF.js output and stops on unexpected asset changes.

## GitHub Pages

The build uses relative asset paths for a project site. The live site serves the self-contained **npm run offline** output as **docs/index.html**. To host a split build instead, publish the contents of **dist** as the site. No base URL, environment secrets or server-side routes are required. Source and documentation can live on the same branch with the release build in **docs**.

For a new public GitHub repository, **bash scripts/create-pages.sh** uses the active GitHub CLI account, builds and tests the project, then publishes an explicit list of project files and the static build. It stops if repository creation fails. Run it only when creating a new public project. An existing deployment can be updated by copying the new build into its Pages directory and committing that release. Keep all input and output files outside the repository. See [GitHub Pages publishing sources](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site).

## Settings and limits

- Auto checks the layout and original tags for each PDF. A recognized document that fails a safety check stays in its original workflow.
- Default repair reconciles all known sections. Turning off table reconstruction in Repair selects a limited pass. It keeps the existing tag tree and page streams, handles an isolated main heading, summaries for exactly matched tables, existing link descriptions and document settings. It cannot fix a faulty grid or replace missing content associations. Full requires table reconstruction.
- One H1 remains mandatory when optional heading corrections are off. Turning off reading-order correction uses source section order while keeping the title first and rows coherent. Disabled options can leave incomplete results. Use the defaults for comparison.
- Match failures stop the affected file and allow the rest of the batch to continue. Unknown figures, unrecognized grids and layouts, split amounts, new encodings and complex input types may require Acrobat. No OCR engine, font replacement, external link checking or automatic visual contrast assessment is included.
- Source code is MIT licensed. See [third-party notices](THIRD-PARTY.txt), [processing and safety details](ARCHITECTURE.md), [privacy](PRIVACY.md) and [validation results](TESTING.md).
