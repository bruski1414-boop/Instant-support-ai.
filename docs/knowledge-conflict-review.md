# Knowledge conflict review

## Purpose

The knowledge conflict review helps hotel owners and administrators inspect possible duplicate-title groups. A matching title and category are only a discovery signal; they do not establish that two documents disagree or that either document is incorrect.

## Data and access

- `GET /api/admin/knowledge/conflicts` requires an authenticated owner or admin.
- The endpoint derives the organisation exclusively from the authenticated actor and returns candidate document IDs, titles, categories, approval state, source references, review dates and update timestamps.
- The endpoint deliberately does not return document bodies. The dashboard obtains the tenant's documents from the existing authenticated knowledge endpoint and joins candidate IDs in memory for the manager's side-by-side view.
- Staff and viewer roles do not receive the manager-only conflict comparison.
- Candidate groups are built only from documents in the same organisation, with normalized title and category matching.
- Each document can carry an optional effective-from and effective-until date. The API validates calendar dates and rejects reversed ranges; these fields are stored in version history as well.

## Manager workflow

1. Open Knowledge Base and inspect the candidate group.
2. Compare each document's full text, source reference, approval state, review due date and last update.
3. Check the underlying hotel source material and determine whether the documents are genuinely inconsistent, merely overlapping, or intentionally different.
4. Check the effective dates and review signals. The report flags multiple approved documents, overlapping effective periods, expired documents and documents not yet effective. These are review priorities, not proof of a contradiction.
4. If a correction is needed, use the existing knowledge editing and approval workflow. Content edits revoke approval and require a manager to verify the revised content before it is used for guest answers.

## Safety and limitations

- Veyra does not auto-merge, overwrite, delete, select a winner, or approve a candidate.
- A source reference is metadata supplied by the hotel; this view does not independently verify that the source is authentic, current or accessible.
- The dashboard displays the saved document content for comparison. It does not generate a semantic contradiction score or claim that a conflict exists. Different approved documents are not automatically considered contradictory; effective-period overlap is a date-range signal, not a content judgement.
- Effective dates are hotel-entered metadata and are not independently verified against the referenced source.
- Version history remains available on each document through the existing version-history control.
- This is a manager review aid, not a substitute for hotel policy ownership or source-of-truth governance.


## Source verification

- Each knowledge document has a manager-recorded source verification timestamp and verifier.
- Owners and administrators can verify a source only after the document is approved and has a non-empty source reference.
- Verification is an explicit human attestation that the manager checked the referenced source; Veyra does not fetch or authenticate that source automatically.
- Editing the title, category, content, source reference or effective dates clears the verification timestamp and verifier. The changed document also loses approval and must be reviewed again.
- Verification writes the `knowledge.source_verified` audit event in the same database transaction as the verification state.
- This state is not a claim that the external source will remain current. Hotels should recheck it on policy changes and according to their own review schedule.


## Related policy review

- Owners and administrators can open the related-document review for a knowledge entry.
- `GET /api/admin/knowledge/:id/impact` returns up to 100 other documents in the same tenant and category, with approval, source and review metadata.
- Category matches are deliberately called review candidates. A shared category does not prove that a document is affected, that answers or workflows depend on it, or that the documents conflict.
- The view does not inspect guest conversations, infer downstream dependencies, or automatically edit, approve or deactivate other documents. Managers decide which candidates need checking.


## Guest-answer evidence provenance

- Guest knowledge retrieval includes only approved documents whose review date has not passed and whose effective date window includes the current database date.
- When the model supplies exact evidence quotations, Veyra deterministically matches each quotation against the content of the approved documents loaded for that hotel. It does not accept a model-generated document ID as proof.
- Matching document IDs, title/category and effective-date snapshots, source reference, source-verification timestamp and the exact quotation are stored against the assistant message in `message_knowledge_evidence`.
- The message and evidence records are written in the same transaction. Before saving a document match, Veyra checks that the document is still approved, currently effective, within its review date, and still contains the exact quotation with the same source metadata. If the source changed while the answer was being prepared, the transaction fails rather than saving stale provenance.
- The manager conversation view displays the exact quotation and the document/source metadata. This supports later investigation; it is not a guarantee that the model used only that quotation for every sentence.
- Evidence from current hotel offers is managed separately by offer attribution and is not represented as a knowledge-document citation.
- Evidence records are tenant-scoped and are deleted when the associated conversation or knowledge document is deleted. Existing conversation retention and backup policies still apply.
