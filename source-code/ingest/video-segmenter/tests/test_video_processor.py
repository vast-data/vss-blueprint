"""Tests for segmenter resolution capping and video filter chain."""
import unittest

from common.video_processor import capped_video_size, output_video_filters


class VideoProcessorResolutionTests(unittest.TestCase):
    def test_1080p_and_smaller_are_untouched(self):
        self.assertIsNone(capped_video_size(1920, 1080, 1080))
        self.assertIsNone(capped_video_size(1280, 720, 1080))
        self.assertIsNone(capped_video_size(640, 360, 1080))
        self.assertIsNone(capped_video_size(1080, 1920, 1080))

    def test_4k_downscales_to_1080p(self):
        self.assertEqual(capped_video_size(3840, 2160, 1080), (1920, 1080))

    def test_1440p_downscales_to_1080p(self):
        self.assertEqual(capped_video_size(2560, 1440, 1080), (1920, 1080))

    def test_portrait_4k_downscales_to_portrait_1080p(self):
        self.assertEqual(capped_video_size(2160, 3840, 1080), (1080, 1920))

    def test_result_sides_are_even(self):
        width, height = capped_video_size(3413, 1919, 1080)
        self.assertEqual((width % 2, height % 2), (0, 0))

    def test_zero_disables_cap(self):
        self.assertIsNone(capped_video_size(3840, 2160, 0))

    def test_filters_none_when_no_scaling_needed(self):
        self.assertIsNone(output_video_filters(None, None, scale_size=None))

    def test_filters_scale_only_without_setsar_for_square_4k(self):
        self.assertEqual(
            output_video_filters(None, None, scale_size=(1920, 1080)),
            "scale=1920:1080:flags=lanczos",
        )

    def test_filters_deinterlace_before_scale_and_setsar(self):
        self.assertEqual(
            output_video_filters((2560, 1440), "tff", scale_size=(1920, 1080)),
            "yadif=0:0:0,scale=1920:1080:flags=lanczos,setsar=1",
        )


if __name__ == "__main__":
    unittest.main()
