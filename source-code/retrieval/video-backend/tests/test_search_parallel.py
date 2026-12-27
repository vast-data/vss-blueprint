"""Searches run in background threads and reuse the hybrid threads and driver connection."""
import asyncio
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

from src.api.v1 import search as search_api
from src.models.user import User
from src.schemas.search import VideoSearchRequest
from src.services import vastdb_service as vdb

USER = User(username="u", auth_type="user", token_claims={})


def _service() -> vdb.VastDBService:
    with mock.patch.object(vdb.VastDBService, "_connect"), mock.patch.object(vdb.VastDBService, "_setup_adbc"):
        return vdb.VastDBService()


class SearchParallelTests(unittest.TestCase):
    def test_searches_overlap_and_event_loop_stays_free(self):
        together = threading.Barrier(4)  # passes only if 4 searches run at the same time

        def slow_search(request, user):
            together.wait(timeout=5)
            time.sleep(0.3)
            return request.query

        async def run():
            tasks = [
                asyncio.create_task(search_api.search_videos(VideoSearchRequest(query=str(i)), USER))
                for i in range(4)
            ]
            ticks = 0
            while not all(t.done() for t in tasks):
                await asyncio.sleep(0.02)
                ticks += 1
            return [t.result() for t in tasks], ticks

        with mock.patch.object(search_api, "_run_search", slow_search):
            results, ticks = asyncio.run(run())
        self.assertEqual(results, ["0", "1", "2", "3"])
        self.assertGreater(ticks, 3)

    def test_parallel_hybrid_searches_finish(self):
        service = _service()
        original = service.similarity_search

        def branch(*args, **kwargs):
            if kwargs.get("search_mode") == "hybrid":
                return original(*args, **kwargs)
            time.sleep(0.01)
            return [], 1.0, 0, "sql"

        service.similarity_search = branch
        n = service.settings.search_max_parallel
        with ThreadPoolExecutor(n) as pool:
            futures = [
                pool.submit(service.similarity_search, query_embedding=[0.1], top_k=5, user=USER,
                            search_mode="hybrid", query_visual_embedding=[0.1])
                for _ in range(n * 3)
            ]
            for f in futures:
                self.assertEqual(f.result(timeout=10)[0], [])

    def test_driver_database_is_opened_once(self):
        service = _service()
        service._adbc_connection = {"driver_path": "x", "endpoint": "e", "access_key": "a", "secret_key": "s"}
        with mock.patch.object(vdb.adbc_driver_manager.dbapi, "connect") as connect:
            with ThreadPoolExecutor(8) as pool:
                list(pool.map(lambda _: service._adbc_connect(), range(40)))
        self.assertEqual(connect.call_count, 1)
        self.assertEqual(connect.return_value.adbc_clone.call_count, 40)


if __name__ == "__main__":
    unittest.main()
