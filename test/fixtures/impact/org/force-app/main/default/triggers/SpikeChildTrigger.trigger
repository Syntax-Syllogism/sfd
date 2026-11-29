trigger SpikeChildTrigger on Spike_Child__c (before insert, before update, after update) {
    if (Trigger.isBefore) {
        for (Spike_Child__c c : Trigger.new) {
            if (c.Status__c == null) { c.Status__c = 'New'; }
        }
    } else {
        SpikeChildService.afterUpdate(Trigger.new);
    }
}
