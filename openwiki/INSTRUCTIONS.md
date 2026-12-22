# Maintain the Pylot wiki

Edit the canonical page in this directory. Use the CLI, provider implementation,
tests, and exact release artifacts to verify behavior. Link source paths in
frontmatter using `repo://` resources. Keep operator-specific receipts and
credential values in their owning private workspaces.

Choose the page by the change. Operator tasks belong in `handbook/` or
`guides/`. API and package behavior belong in `reference/`. Architecture
decisions belong in `decisions/`; release procedures in `maintainers/`;
dated observations in `evidence/`. A dated observation describes its own
version and deployment.

Keep the root README, package README files, and `docs/` Markdown paths as
entry points for existing links. Match the section IDs when moving a heading
that has inbound links. Skills under `skills/` remain runnable instructions.

Keep authored pages out of OpenWiki generation plans. Review generated
additions like any documentation change. Use a disposable clone when
experimenting with initialization. OpenWiki initialization can replace the
wiki tree.

Use GitHub's documentation checks to verify repository links and actual
OpenWiki retrieval. Keep temporary cloud access and account credentials out
of documentation checks.
