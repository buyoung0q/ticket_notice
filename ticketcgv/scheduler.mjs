export class DateScheduler {
  constructor({pollSeconds=180,priorityPollSeconds=15}={}){
    if(!Number.isInteger(pollSeconds)||pollSeconds<60||pollSeconds>3600||!Number.isInteger(priorityPollSeconds)||priorityPollSeconds<10||priorityPollSeconds>pollSeconds)throw Object.assign(Error('CGV_POLL_INTERVAL_INVALID'),{code:'CGV_POLL_INTERVAL_INVALID'});
    this.normalMs=pollSeconds*1000;this.priorityMs=priorityPollSeconds*1000;this.jobs=new Map();this.burst=0;
  }
  setCalendar(days,preparingDates={},now=Date.now()){
    const allowed=new Set(days.filter(d=>!d.disabled).map(d=>d.date));
    for(const date of this.jobs.keys())if(!allowed.has(date))this.jobs.delete(date);
    for(const date of allowed){
      if(!this.jobs.has(date))this.jobs.set(date,{date,due:now,checked:false,priority:!!preparingDates[date]});
      else this.jobs.get(date).priority=!!preparingDates[date];
    }
  }
  next(now=Date.now()){
    const due=[...this.jobs.values()].filter(j=>j.due<=now).sort((a,b)=>a.due-b.due||a.date.localeCompare(b.date));
    const hot=due.find(j=>j.priority),normal=due.find(j=>!j.priority);
    // Priority dates cannot starve unseen/normal dates, including new releases.
    const job=hot&&(!normal||this.burst<2)?hot:normal;
    if(!job)return null;
    this.burst=job.priority?this.burst+1:0;
    return {...job};
  }
  completed(date,preparing,now=Date.now()){
    const job=this.jobs.get(date);if(!job)return;
    Object.assign(job,{checked:true,priority:preparing,due:now+(preparing?this.priorityMs:this.normalMs)});
  }
  get baselineComplete(){return [...this.jobs.values()].every(j=>j.checked);}
  waitMs(now=Date.now()){
    return Math.max(0,Math.min(1000,...[...this.jobs.values()].map(j=>j.due-now)));
  }
}
