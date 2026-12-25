"""L3 wiki ingestion: compliant MediaWiki clients, PRTS / Terra Wikitext AST parsers, Penguin Stats drop rates.

Submodules:
- ``pipelines.l3_wiki.client``: rate-limited (<= 1 req/s, concurrency 1) MediaWiki client + raw archiving.
- ``pipelines.l3_wiki.prts_parser``: mwparserfromhell AST parsing of PRTS pages into entity_mechanics (L3_prts).
- ``pipelines.l3_wiki.terra_parser``: Terra Wiki Notes/Mechanics/Trivia + English aliases (L3_terra).
- ``pipelines.l3_wiki.penguin_client``: Penguin Statistics v2 matrix -> drop_rates.
"""

__all__ = ["client", "prts_parser", "terra_parser", "penguin_client"]
