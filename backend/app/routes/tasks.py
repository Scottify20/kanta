"""Background task status polling and cancellation routes."""
from fastapi import APIRouter, HTTPException

from app.tasks import tasks_db

router = APIRouter(prefix="/api", tags=["Tasks"])


@router.get("/status/{task_id}")
def get_task_status(task_id: str):
    if task_id not in tasks_db:
        raise HTTPException(status_code=404, detail="Task ID not found")
    return tasks_db[task_id]


@router.post("/cancel/{task_id}")
def cancel_task(task_id: str):
    if task_id not in tasks_db:
        raise HTTPException(status_code=404, detail="Task ID not found")
    task = tasks_db[task_id]
    if task["status"] in ["completed", "failed", "cancelled"]:
        return {"status": task["status"], "message": f"Task already {task['status']}"}
    task["cancel_requested"] = True
    task["status"] = "cancelling"
    task["step"] = "Abortion requested..."
    return {"status": "cancelling", "task_id": task_id}
