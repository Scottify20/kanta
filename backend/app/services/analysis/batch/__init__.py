"""Backwards-compatible facade re-exporting batch task registry, lyrics, metadata, and MIDI archive jobs."""
from __future__ import annotations

from app.services.analysis.batch.metadata import (
    ALLOWED_TAG_APPLY_FIELDS,
    METADATA_FIELDS,
    apply_selected_metadata,
    start_batch_lyrics,
    start_batch_metadata,
)
from app.services.analysis.batch.midi_archive import (
    start_batch_midi_archive,
    start_batch_midi_realign,
)
from app.services.analysis.batch.registry import (
    TERMINAL_STATUSES,
    claim_batch_task,
    clear_batch_proposals,
    get_active_batch_tasks,
    is_batch_active,
)

__all__ = [
    "ALLOWED_TAG_APPLY_FIELDS",
    "METADATA_FIELDS",
    "TERMINAL_STATUSES",
    "apply_selected_metadata",
    "claim_batch_task",
    "clear_batch_proposals",
    "get_active_batch_tasks",
    "is_batch_active",
    "start_batch_lyrics",
    "start_batch_metadata",
    "start_batch_midi_archive",
    "start_batch_midi_realign",
]