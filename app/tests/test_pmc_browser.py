"""PMC web reading must preserve source and paper identity through retries."""
import asyncio
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from pydantic import ValidationError
from test_documents import TestClient, main

pmc = main.pmc_browser


class PmcReadingTests(unittest.TestCase):
    def setUp(self):
        self.article = {
            'pmcid': 'PMC12345', 'title': 'Synthetic cohort', 'doi': '10.1234/Cohort',
            'pmid': '98765', 'url': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/',
            'paragraphs': [{'id': 'P1', 'text': 'Not selected. Participants provided consent.', 'section': 'Methods'},
                           {'id': 'P2', 'text': 'A cohort of 40 was recruited. After screening 36 remained.',
                            'section': 'Results', 'anchor': 'results-1'},
                           {'id': 'P3', 'text': 'The association has limitations.', 'section': 'Discussion'}],
        }
        self.selection = {'paragraphIds': ['P1', 'P2'], 'text': 'provided consent.\nA cohort of 40 was recruited.'}
        self.settings = {**main.DEFAULT_SETTINGS, 'api_key': 'test'}
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for field, value in [('DATA_DIR', root), ('PAPERS_DIR', root/'papers'), ('TRASH_DIR', root/'trash')]:
            self.enterContext(patch.object(main, field, value))
        self.client = self.enterContext(TestClient(main.app))

    def reading(self, **fields):
        return pmc.Reading.model_validate({'article': self.article, 'mode': 'article', **fields})

    def save(self, **fields):
        body = pmc.SaveReading.model_validate({'article': self.article, 'mode': 'article',
                                               'markdown': 'Study result [P2]', **fields})
        return main.save_pmc_webpage(body)

    def test_selected_text_and_original_ids_only(self):
        model = AsyncMock(return_value='40 people were recruited [P2].')
        with patch.object(pmc.llm, 'chat_once', model):
            result = asyncio.run(pmc.analyze(self.reading(mode='selection', selection=self.selection), self.settings))
        context = model.await_args.args[3][-1]['content']
        self.assertNotIn('Not selected', context)
        self.assertNotIn('screening', context)
        self.assertNotIn('association', context)
        self.assertIn('[P1] Methods\nprovided consent.', context)
        self.assertIn('[P2] Results\nA cohort of 40 was recruited.', context)
        self.assertIn('网页选区，共 2 段', result['markdown'])
        self.assertEqual(main.list_meta(), [])

    def test_paired_browser_reads_then_archives_via_public_routes(self):
        local = self.enterContext(TestClient(main.app, base_url='http://127.0.0.1:8765'))
        code = local.post('/api/pmc-browser/pair', headers={'X-BioReader-Client': 'settings'}).json()['code']
        self.addCleanup(local.delete, '/api/pmc-browser/pair', headers={'X-BioReader-Client': 'settings'})
        headers = {'Authorization': 'Bearer ' + code.rsplit(':', 1)[1], 'Origin': 'chrome-extension://' + 'a'*32}
        request = {'mode': 'selection', 'article': self.article, 'selection': self.selection, 'question': '样本量？'}
        with (patch.object(main, 'load_settings', return_value=self.settings),
              patch.object(pmc.llm, 'chat_once', AsyncMock(return_value='样本量为 40 [P2]。'))):
            response = local.post('/api/pmc-browser/analyze', json=request, headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        request.update(response.json())
        saved = local.post('/api/pmc-browser/save', json=request, headers=headers)
        self.assertEqual(saved.status_code, 200, saved.text)
        note = local.get('/api/papers/' + saved.json()['paperId']).json()['pmc_browser_notes'][0]
        self.assertEqual(note['question'], '样本量？')
        self.assertEqual(note['markdown'], request['markdown'])

    def test_frontiers_read_and_save_to_same_doi_as_pmc(self):
        doi = '10.3389/fimmu.2026.1981010'
        url = 'https://www.frontiersin.org/journals/immunology/articles/' + doi + '/full'
        frontiers = {**self.article, 'doi': doi, 'url': url}
        del frontiers['pmcid'], frontiers['pmid']
        local = self.enterContext(TestClient(main.app, base_url='http://127.0.0.1:8765'))
        code = local.post('/api/pmc-browser/pair', headers={'X-BioReader-Client': 'settings'}).json()['code']
        self.addCleanup(local.delete, '/api/pmc-browser/pair', headers={'X-BioReader-Client': 'settings'})
        headers = {'Authorization': 'Bearer ' + code.rsplit(':', 1)[1], 'Origin': 'chrome-extension://' + 'b'*32}
        body = {'article': frontiers, 'mode': 'article', 'reading_depth': 'quick'}
        with (patch.object(main, 'load_settings', return_value=self.settings),
              patch.object(pmc.llm, 'chat_once', AsyncMock(return_value='Source observation [P2].'))):
            result = local.post('/api/pmc-browser/analyze', headers=headers, json=body)
        self.assertEqual(result.status_code, 200, result.text)
        body.update(result.json())
        saved = local.post('/api/pmc-browser/save', headers=headers, json=body)
        self.assertEqual(saved.status_code, 200, saved.text)
        pid = saved.json()['paperId']
        paper = local.get('/api/papers/' + pid).json()
        self.assertEqual(paper['doi'], doi)
        self.assertFalse(paper.get('pmcid'))
        self.assertEqual(paper['article_url'], url)
        frontiers_note = paper['pmc_browser_notes'][0]
        self.assertEqual(frontiers_note['doi'], doi)
        self.assertNotIn('pmcid', frontiers_note)
        self.assertEqual(frontiers_note['url'], url)
        self.assertEqual(frontiers_note['sources'], [frontiers['paragraphs'][1]])
        body['article'] = {**frontiers, 'url': url + '/'}
        self.assertEqual(local.post('/api/pmc-browser/save', headers=headers, json=body).json(),
                         {'paperId': pid, 'duplicate': True})
        body['article'] = {**self.article, 'doi': doi, 'url': self.article['url'].rstrip('/')}
        self.assertEqual(local.post('/api/pmc-browser/save', headers=headers, json=body).json(),
                         {'paperId': pid, 'duplicate': False})
        reopened = local.get('/api/papers/' + pid).json()
        self.assertEqual(reopened['pmcid'], self.article['pmcid'])
        self.assertEqual([n['url'] for n in reopened['pmc_browser_notes']], [url, self.article['url']])
        self.assertNotIn('doi', reopened['pmc_browser_notes'][1])  # Retain legacy PMC note hashes.
        self.assertEqual(len(main.list_meta()), 1)

    def test_frontiers_identity_requires_matching_fulltext_url_and_doi(self):
        doi = '10.3389/fimmu.2026.1981010'
        url = 'https://www.frontiersin.org/journals/immunology/articles/' + doi + '/full'
        article = {**self.article, 'doi': doi, 'url': url, 'pmcid': ''}
        for changes in ({'doi': ''}, {'doi': doi + '0'}, {'url': url.replace('/full', '/abstract')},
                        {'url': url.replace('www.', 'other.')}, {'url': url.replace('.org/', '.org:8765/')},
                        {'url': url.replace('https://', 'https://user@')}, {'url': url + '#other'},
                        {'url': url.replace(doi, '10.1234/other')}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                self.reading(article={**article, **changes})
        # A record imported from its publisher link can predate DOI metadata.
        existing = main.create_identifier_paper({'title': 'Imported article', 'url': url,
                                                 '_link': {'article_url': url}})
        saved = self.save(article=article)
        self.assertEqual(saved['paperId'], existing['id'])
        self.assertEqual(main.get_paper(existing['id'])['doi'], doi)

    def test_publisher_urls_share_doi_with_library_and_keep_source_links(self):
        publishers = [
            ('10.1371/journal.pone.0000308', 'https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0000308'),
            ('10.1038/s41586-020-2649-2', 'https://www.nature.com/articles/s41586-020-2649-2'),
            ('10.1007/bf03349590', 'https://link.springer.com/article/10.1007/BF03349590'),
        ]
        local = self.enterContext(TestClient(main.app, base_url='http://127.0.0.1:8765'))
        code = local.post('/api/pmc-browser/pair', headers={'X-BioReader-Client': 'settings'}).json()['code']
        self.addCleanup(local.delete, '/api/pmc-browser/pair', headers={'X-BioReader-Client': 'settings'})
        headers = {'Authorization': 'Bearer ' + code.rsplit(':', 1)[1], 'Origin': 'chrome-extension://' + 'b'*32}
        for index, (doi, url) in enumerate(publishers):
            with self.subTest(url=url):
                landing = url + ('&' if '?' in url else '?') + 'utm_source=example#results'
                article = {'title': 'Publisher example', 'url': landing, 'doi': doi, 'paragraphs': self.article['paragraphs']}
                paper = main.create_identifier_paper({'title': 'Original import', 'url': landing, '_link': {'article_url': landing}})
                body = {'article': article, 'mode': 'selection', 'selection': self.selection}
                with (patch.object(main, 'load_settings', return_value=self.settings),
                      patch.object(pmc.llm, 'chat_once', AsyncMock(return_value='Source observation [P2].'))):
                    result = local.post('/api/pmc-browser/analyze', headers=headers, json=body)
                self.assertEqual(result.status_code, 200, result.text)
                body.update(result.json())
                saved = local.post('/api/pmc-browser/save', headers=headers, json=body)
                self.assertEqual(saved.status_code, 200, saved.text)
                self.assertEqual(saved.json(), {'paperId': paper['id'], 'duplicate': False})
                body['article'] = {**article, 'url': url}
                self.assertEqual(local.post('/api/pmc-browser/save', headers=headers, json=body).json()['duplicate'], True)
                cross_id = f'PMC{33310 + index}'
                pmc_url = 'https://pmc.ncbi.nlm.nih.gov/articles/' + cross_id + '/'
                body['article'] = {**article, 'pmcid': cross_id, 'url': pmc_url}
                self.assertEqual(local.post('/api/pmc-browser/save', headers=headers, json=body).json(),
                                 {'paperId': paper['id'], 'duplicate': False})
                notes = local.get('/api/papers/' + paper['id']).json()['pmc_browser_notes']
                self.assertEqual([n['url'] for n in notes], [url, pmc_url])
                self.assertEqual(notes[0]['doi'], doi)
                self.assertEqual(notes[0]['sources'][0]['anchor'], 'results-1')
                with self.assertRaises(ValidationError):
                    self.reading(article={**article, 'doi': '10.1234/other'})
        self.assertEqual(len(main.list_meta()), 3)

    def test_publisher_source_rejects_non_article_paths_and_ambiguous_ids(self):
        for url in (
                'https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0001&id=10.1371/journal.pone.0001',
                'https://journals.plos.org/plosone/article/file?id=10.1371/journal.pone.0001',
                'https://link.springer.com/login?next=/article/10.1007/example',
                'https://link.springer.com/article/10.1007/example.pdf',
                'https://www.nature.com/articles/latest',
                'https://www.nature.com@elsewhere.example/articles/s41586-020-2649-2',
                'https://www.nature.com/articles/s41586-020-2649-2.pdf'):
            with self.subTest(url=url):
                self.assertIsNone(pmc.publisher_source(url))

    def test_article_depth_survives_analyze_save_and_reopen_with_legacy_support(self):
        model = AsyncMock(return_value='证据 【p 1–P2】。')
        with patch.object(pmc.llm, 'chat_once', model):
            for depth, label in (('quick', '速读'), ('deep', '精读')):
                result = asyncio.run(pmc.analyze(self.reading(reading_depth=depth), self.settings))
                self.assertEqual(result['reading_depth'], depth)
                self.assertIn(label, model.await_args.args[3][1]['content'])
                self.assertIn('证据 [P1][P2]。', result['markdown'])
                self.assertIn(label, result['markdown'])
                self.assertFalse(self.save(**result)['duplicate'])
                self.assertTrue(self.save(**result)['duplicate'])
            for reading in (self.reading(), self.reading(mode='selection', selection=self.selection, reading_depth='deep')):
                self.assertNotIn('reading_depth', asyncio.run(pmc.analyze(reading, self.settings)))
        self.assertNotIn('reading_depth', pmc.saved_note(pmc.SaveReading(
            **self.reading().model_dump(), markdown='旧版 [P1]')))
        notes = main.get_paper(main.list_meta()[0]['id'])['pmc_browser_notes']
        self.assertEqual([n['reading_depth'] for n in notes], ['quick', 'deep'])
        self.assertEqual([p['id'] for p in notes[1]['sources']], ['P1', 'P2'])
        with self.assertRaises(ValidationError):
            self.reading(reading_depth='unknown')

    def test_invalid_ranges_identifiers_and_citations(self):
        for selection in (None, {'paragraphIds': ['P1', 'P3'], 'text': 'association'},
                          {'paragraphIds': ['P2', 'P1'], 'text': 'A cohort'},
                          {'paragraphIds': ['P2'], 'text': 'Another article'},
                          {'paragraphIds': ['P1', 'P2'], 'text': 'provided consent.'}):
            with self.subTest(selection=selection), self.assertRaises(HTTPException):
                self.reading(mode='selection', selection=selection).passages()
        for values in ({'url': self.article['url'].replace('12345', '321')},
                       {'url': 'https://example.com/'}, {'doi': 'fake DOI'},
                       {'paragraphs': self.article['paragraphs'] + [self.article['paragraphs'][0]]}):
            with self.subTest(values=values), self.assertRaises(ValidationError):
                self.reading(article={**self.article, **values})
        for response in ('No cited paragraph', 'Mixed [P1][P3]', 'Unsupported range [P1–P999] and [P2]'):
            with (self.subTest(response=response), patch.object(pmc.llm, 'chat_once', AsyncMock(return_value=response)),
                  self.assertRaises(HTTPException) as raised):
                asyncio.run(pmc.analyze(self.reading(mode='selection', selection=self.selection), self.settings))
            self.assertEqual(raised.exception.status_code, 502)
        with self.assertRaises(HTTPException):
            self.save(mode='selection', selection=self.selection, markdown='Invalid [P3]')
        self.assertEqual(main.list_meta(), [])

    def test_grouped_model_citations_are_saved_as_individual_references(self):
        with patch.object(pmc.llm, 'chat_once', AsyncMock(return_value='Evidence [P1, P2]')):
            result = asyncio.run(pmc.analyze(self.reading(), self.settings))
        self.assertIn('Evidence [P1][P2]', result['markdown'])
        saved = self.save(markdown=result['markdown'])
        note = main.get_paper(saved['paperId'])['pmc_browser_notes'][0]
        self.assertEqual([p['id'] for p in note['sources']], ['P1', 'P2'])

    def test_citation_notation_links_and_unavailable_ranges(self):
        ids = {'P1', 'P2', 'P3', 'P5'}
        for token in ('［p 1，P 2、p3］', '【P1-3】', '[ p1 – p3 ]', '`【P1–P3】`',
                      '［Ｐ１，２；ｐ３］', '[P1至P3]', '[p1～3]'):
            self.assertEqual(pmc.checked_markdown('证据 ' + token, ids),
                             ('证据 [P1][P2][P3]', {'P1', 'P2', 'P3'}))
        text = '数据 `row[P5]`，区间 [P1](95% CI 1.2–2.4)。'
        self.assertEqual(pmc.checked_markdown(text, ids), (text, {'P1'}))
        for text in ('[P3–P5]', '[P3-1]', '【P1-999999】', '[P0] [P1]', '[p1】', '[P1] and [P99',
                     '结论本身没有引文。\n```\n[P2]\n```', '[P2](https://example.org) [P1]',
                     '[P2]: https://example.org', '[P2][link]\n\n[link]: https://example.org',
                     '[[P2]](https://example.org)'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                pmc.checked_markdown(text, ids)

    def test_quick_uses_a_single_labelled_excerpt_within_desktop_budget(self):
        paragraphs = [{'id': f'P{i}', 'section': {5: 'Results', 17: 'Limitations'}.get(i, 'Topic'),
                       'text': 'The article says ' + 'a' * 1600} for i in range(1, 28)]
        request = self.reading(reading_depth='quick', article={**self.article, 'paragraphs': paragraphs})
        for budget in (5000, 90000):
            model = AsyncMock(return_value='Evidence [P5][P17].')
            with patch.object(pmc.llm, 'chat_once', model):
                result = asyncio.run(pmc.analyze(request, {**self.settings, 'max_chars': budget}))
            self.assertEqual(model.await_count, 1)
            material = model.await_args.args[3][1]['content'].split('<资料>\n')[1].split('\n</资料>')[0]
            self.assertLessEqual(len(material), min(budget, 12000))
            self.assertEqual(len(pmc.CITATION.findall(material)), 12)
            for n in (1, 5, 17, 27):
                self.assertIn(f'[P{n}]', material)
            self.assertIn('27 段，节选 12 段', result['markdown'])

    def test_only_the_failed_chunk_retries_with_the_same_sources(self):
        paragraphs = [{'id': f'P{i}', 'section': '', 'text': 'a' * 3300} for i in range(1, 4)]
        calls = []

        async def answer(_url, _key, _model, messages, **kwargs):
            material = messages[-1]['content'].split('<资料>\n')[1].split('\n</资料>')[0]
            calls.append(material)
            if material.startswith('[P2]') and calls.count(material) == 1:
                return 'Wrong [P1]'
            return 'Evidence ' + ''.join('[' + p + ']' for p in pmc.CITATION.findall(material))

        request = self.reading(reading_depth='deep', article={**self.article, 'paragraphs': paragraphs})
        with patch.object(pmc.llm, 'chat_once', answer):
            result = asyncio.run(pmc.analyze(request, {**self.settings, 'max_chars': 5000}))
        self.assertEqual(len(calls), 5)
        self.assertEqual(sum(m.startswith('[P2]') for m in calls), 2)
        self.assertIn('按 3 组整理后综合', result['markdown'])
        self.assertIn('[P1][P2][P3]', result['markdown'])

    def test_long_article_maps_all_paragraphs_and_retains_evidence_ids(self):
        paragraphs = [{'id': f'P{i}', 'section': 'Results', 'text': f'MARKER{i} ' + 'x' * 2900} for i in range(1, 8)]
        calls = []

        async def summarize(_url, _key, _model, messages, **kwargs):
            material = messages[-1]['content'].split('<资料>\n', 1)[1].split('\n</资料>', 1)[0]
            calls.append(material)
            refs = pmc.CITATION.findall(material)
            return 'Evidence ' + ''.join('[' + ref + ']' for ref in refs)

        with patch.object(pmc.llm, 'chat_once', summarize):
            result = asyncio.run(pmc.analyze(self.reading(article={**self.article, 'paragraphs': paragraphs}),
                                             {**self.settings, 'max_chars': 5000}))
        self.assertEqual(len(calls), 8)
        for i in range(1, 8):
            self.assertTrue(any(f'MARKER{i} ' in c for c in calls[:-1]))
            self.assertIn(f'[P{i}]', calls[-1])
        self.assertIn('7 组整理后综合', result['markdown'])
        self.assertIn('[P7]', result['markdown'])

    def test_save_retry_race_and_desktop_reopen_preserve_pdf_notes(self):
        paper = main.create_identifier_paper({'doi': '10.1234/cohort', 'title': 'Original title'})
        self.client.patch('/api/papers/' + paper['id'], json={'notes': 'my private notes'}).raise_for_status()
        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(lambda _: self.save(mode='selection', selection=self.selection), range(8)))
        self.assertEqual({r['paperId'] for r in results}, {paper['id']})
        self.assertEqual(sum(not r['duplicate'] for r in results), 1)
        self.assertEqual(main.app.state.pmc_last_save[0], paper['id'])
        self.save(markdown='Another reading [P3]')
        saved = self.client.get('/api/papers/' + paper['id']).json()
        self.assertEqual((saved['title'], saved['notes'], saved['pmcid'], saved['pmid']),
                         ('Original title', 'my private notes', 'PMC12345', '98765'))
        self.assertEqual(len(saved['pmc_browser_notes']), 2)
        note = saved['pmc_browser_notes'][0]
        self.assertEqual(note['selection'], self.selection['text'])
        self.assertEqual(note['sources'], [{'id': 'P2', 'text': 'A cohort of 40 was recruited.',
                                            'section': 'Results', 'anchor': 'results-1'}])
        self.assertNotIn('pmc_browser_notes', self.client.get('/api/papers').json()[0])
        self.assertEqual(len(main.list_meta()), 1)

    def test_new_pmc_only_and_legacy_url_match(self):
        self.article.pop('pmid')
        self.article.pop('doi')
        pid = self.save()['paperId']
        self.assertTrue(self.save()['duplicate'])
        saved = main.read_meta(main.paper_dir(pid))
        self.assertEqual((saved['source'], saved['has_file'], saved['url']), ('url', False, self.article['url']))
        del saved['pmcid']
        main.write_meta(main.paper_dir(pid), saved)
        self.assertTrue(self.save()['duplicate'])
        self.assertEqual(main.read_meta(main.paper_dir(pid))['pmcid'], self.article['pmcid'])

    def test_stale_metadata_write_does_not_overwrite_archives_or_load_them_for_listing(self):
        paper = main.create_identifier_paper({'doi': '10.1234/cohort', 'title': 'Original title'})
        directory = main.paper_dir(paper['id'])
        stale = main.read_meta(directory)
        self.save()
        self.save(markdown='Second result [P1]')
        stale['notes'] = 'An edit started before the browser save'
        main.write_meta(directory, stale)
        with patch.object(pmc, 'read_archive', side_effect=AssertionError('listing loaded excerpts')):
            self.assertEqual([r['id'] for r in main.list_meta()], [paper['id']])
        self.assertNotIn('pmc_browser_notes', main._raw_meta(directory))
        reopened = main.get_paper(paper['id'])
        self.assertEqual(reopened['notes'], stale['notes'])
        self.assertEqual([r['markdown'] for r in reopened['pmc_browser_notes']],
                         ['Study result [P2]', 'Second result [P1]'])

    def test_legacy_archive_migration_is_retryable_and_stale_snapshot_cannot_revive_it(self):
        pid = self.save()['paperId']
        directory = main.paper_dir(pid)
        archive = directory/(pmc.ARCHIVE + '.json')
        legacy = json.loads(archive.read_text('utf-8'))
        main.atomic_json(directory/'meta.json', {**main._raw_meta(directory), 'pmc_browser_notes': legacy})
        archive.unlink()
        stale = main.read_meta(directory)
        self.assertEqual(main.get_paper(pid)['pmc_browser_notes'], legacy)
        with patch.object(main, 'write_meta', side_effect=OSError('disk full')), self.assertRaises(OSError):
            self.save(markdown='Second result [P1]')
        self.assertEqual(len(main.get_paper(pid)['pmc_browser_notes']), 2)
        self.assertTrue(self.save(markdown='Second result [P1]')['duplicate'])
        main.write_meta(directory, stale)
        self.assertNotIn('pmc_browser_notes', main._raw_meta(directory))
        self.assertEqual(len(main.get_paper(pid)['pmc_browser_notes']), 2)

    def test_damaged_sidecar_is_visible_and_never_replaced(self):
        pid = self.save()['paperId']
        directory = main.paper_dir(pid)
        archive = directory/(pmc.ARCHIVE + '.json')
        for corrupted in (b'{not json', b'[{"id":"invalid"}]', b'null'):
            with self.subTest(corrupted=corrupted):
                archive.write_bytes(corrupted)
                opened = self.client.get('/api/papers/' + pid)
                self.assertEqual(opened.status_code, 200)
                self.assertIn(pmc.ARCHIVE, [w['kind'] for w in opened.json()['storage_warnings']])
                self.client.patch('/api/papers/' + pid, json={'notes': 'A normal edit'}).raise_for_status()
                with self.assertRaises(HTTPException) as error:
                    self.save(markdown='Second result [P1]')
                self.assertEqual(error.exception.status_code, 409)
                self.assertEqual(archive.read_bytes(), corrupted)

    def test_new_paper_failure_leaves_no_partial_entry(self):
        for module, method in ((pmc, 'atomic_json'), (main, 'write_meta')):
            with (self.subTest(method=method), patch.object(module, method, side_effect=OSError('disk full')),
                  self.assertRaises(OSError)):
                self.save()
            self.assertEqual(list(main.PAPERS_DIR.iterdir()), [])
        self.assertFalse(self.save()['duplicate'])
        self.assertTrue(self.save()['duplicate'])

    def test_conflicting_or_trashed_identity_never_recreates_or_merges(self):
        first = main.create_identifier_paper({'pmid': '98765', 'title': 'Old PMID record'})
        second = main.create_identifier_paper({'doi': '10.1234/cohort', 'title': 'Old DOI record'})
        with self.assertRaises(HTTPException) as conflict:
            self.save()
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertNotIn('pmc_browser_notes', main.read_meta(main.paper_dir(first['id'])))
        self.client.delete('/api/papers/' + second['id']).raise_for_status()
        with self.assertRaises(HTTPException):
            self.save()
        self.client.delete('/api/trash/' + second['id']).raise_for_status()
        self.article['pmcid'] = 'PMC345'
        self.article['url'] = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC345/'
        saved = main.read_meta(main.paper_dir(first['id']))
        saved['pmcid'] = 'PMC987'
        main.write_meta(main.paper_dir(first['id']), saved)
        with self.assertRaises(HTTPException):
            self.save()
        self.assertEqual(len(main.list_meta()), 1)


if __name__ == '__main__':
    unittest.main()
